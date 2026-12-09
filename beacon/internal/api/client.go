package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var pathPart = regexp.MustCompile(`^[A-Za-z0-9._~-]+$`)

var approvalID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

type Client struct {
	base    *url.URL
	token   string
	clients map[int]*http.Client
	// Capabilities are declared at every heartbeat, such as "approvals".
	Capabilities []string
}

type Error struct {
	Status  int
	Message string
}

func (e *Error) Error() string { return e.Message }

type TokenResponse struct {
	Token    string `json:"token"`
	DeviceID string `json:"deviceId"`
}

type Address struct {
	Network   string    `json:"network"`
	Family    int       `json:"family"`
	ExpiresAt time.Time `json:"expiresAt"`
}

type Device struct {
	ID         string    `json:"id"`
	Name       string    `json:"name"`
	AdminName  string    `json:"adminName"`
	AdminEmail string    `json:"adminEmail"`
	LastSeenAt time.Time `json:"lastSeenAt"`
	Addresses  []Address `json:"addresses"`
}

type Heartbeat struct {
	DeviceID string `json:"deviceId"`
	Account  struct {
		Name  string `json:"name"`
		Email string `json:"email"`
	} `json:"account"`
	IP               string    `json:"ip"`
	Network          string    `json:"network"`
	Family           int       `json:"family"`
	ExpiresAt        time.Time `json:"expiresAt"`
	LeaseMinutes     int       `json:"leaseMinutes"`
	HeartbeatSeconds int       `json:"heartbeatSeconds"`
	AutoUpdate       bool      `json:"autoUpdate"`
	UpdateBaseURL    string    `json:"updateBaseUrl"`
	ServerVersion    *string   `json:"serverVersion"`
	AlertsAvailable  bool      `json:"alertsAvailable"`
}

type Alert struct {
	ID        int64     `json:"id"`
	EventKind string    `json:"eventKind"`
	AlertType string    `json:"alertType"`
	Title     string    `json:"title"`
	Body      string    `json:"body"`
	CreatedAt time.Time `json:"createdAt"`
}

// AlertFeed lists the newest alerts after a cursor; Total counts every alert, including older ones omitted.
type AlertFeed struct {
	Cursor int64   `json:"cursor"`
	Total  int     `json:"total"`
	Alerts []Alert `json:"items"`
}

// Approval is a pending sign-in approval. Choices holds three numbers, one
// of which the app shows on its sign-in page.
type Approval struct {
	ID        string    `json:"id"`
	AppName   string    `json:"appName"`
	Context   string    `json:"context"`
	IP        string    `json:"ip"`
	Choices   []int     `json:"choices"`
	CreatedAt time.Time `json:"createdAt"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// ApprovalAnswer is "approve" with the chosen number, "deny", or "report".
type ApprovalAnswer struct {
	Decision string `json:"decision"`
	Number   int    `json:"number,omitempty"`
}

// Events is one answer from the event long-poll. Alerts is nil when the
// signed-in user can't receive Robin Admin alerts or none were requested.
type Events struct {
	Alerts    *AlertFeed `json:"alerts"`
	Approvals []Approval `json:"approvals"`
}

// EventsWaitSeconds keeps each long-poll inside the client's 30-second timeout.
const EventsWaitSeconds = 20

// ParseServerURL permits cleartext only for a local development server.
func ParseServerURL(raw string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u == nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Opaque != "" {
		return nil, errors.New("enter a valid Robin Admin URL without credentials, query, or fragment")
	}
	host := u.Hostname()
	if host == "" {
		return nil, errors.New("Robin Admin URL must have a host")
	}
	if u.Scheme != "https" {
		ip := net.ParseIP(host)
		if u.Scheme != "http" || !(strings.EqualFold(host, "localhost") || (ip != nil && ip.IsLoopback())) {
			return nil, errors.New("Robin Admin URL must use HTTPS except on loopback")
		}
	}
	if u.RawPath != "" || strings.Contains(u.Path, `\`) {
		return nil, errors.New("Robin Admin URL has an invalid base path")
	}
	for _, part := range strings.Split(strings.Trim(u.Path, "/"), "/") {
		if part != "" && (!pathPart.MatchString(part) || part == "." || part == "..") {
			return nil, errors.New("Robin Admin URL has an invalid base path")
		}
	}
	if strings.Contains(u.Path, "//") {
		return nil, errors.New("Robin Admin URL has an invalid base path")
	}
	u.Path = strings.TrimSuffix(u.Path, "/")
	return u, nil
}

func New(rawURL, token string) (*Client, error) {
	base, err := ParseServerURL(rawURL)
	if err != nil {
		return nil, err
	}
	clients := make(map[int]*http.Client, 3)
	for _, family := range []int{0, 4, 6} {
		transport := http.DefaultTransport.(*http.Transport).Clone()
		if family != 0 {
			dialer := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
			network := fmt.Sprintf("tcp%d", family)
			transport.DialContext = func(ctx context.Context, _, address string) (net.Conn, error) {
				return dialer.DialContext(ctx, network, address)
			}
		}
		clients[family] = &http.Client{
			Transport: transport,
			Timeout:   30 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	}
	return &Client{base: base, token: token, clients: clients}, nil
}

func (c *Client) ServerURL() string { return c.base.String() }

func (c *Client) WebURL(path string, params url.Values) string {
	u := *c.base
	u.Path = c.base.Path + path
	u.RawQuery = params.Encode()
	return u.String()
}

func (c *Client) Exchange(ctx context.Context, code, verifier, redirectURI string) (TokenResponse, error) {
	var result TokenResponse
	err := c.request(ctx, 0, http.MethodPost, "/api/beacon/token", map[string]string{
		"code": code, "verifier": verifier, "redirectUri": redirectURI,
	}, &result)
	if err == nil && (result.Token == "" || result.DeviceID == "") {
		err = errors.New("server returned incomplete device credentials")
	}
	return result, err
}

func (c *Client) Heartbeat(ctx context.Context, family int, version string) (Heartbeat, error) {
	var result Heartbeat
	body := map[string]any{"appVersion": version}
	if c.Capabilities != nil {
		body["capabilities"] = c.Capabilities
	}
	err := c.request(ctx, family, http.MethodPost, "/api/beacon/heartbeat", body, &result)
	if err == nil && (net.ParseIP(result.IP) == nil || (result.Family != 4 && result.Family != 6) ||
		result.Network == "" || result.ExpiresAt.IsZero() || result.HeartbeatSeconds < 1 || result.DeviceID == "") {
		err = errors.New("server returned an invalid heartbeat")
	}
	return result, err
}

func (c *Client) Status(ctx context.Context) (Device, error) {
	var result Device
	err := c.request(ctx, 0, http.MethodGet, "/api/beacon/status", nil, &result)
	return result, err
}

func (c *Client) Revoke(ctx context.Context) error {
	return c.request(ctx, 0, http.MethodDelete, "/api/beacon/session", nil, nil)
}

// Events waits up to EventsWaitSeconds for new events. Without alerts the
// feed is left out; otherwise it starts at the server's current position when
// alertsAfter is nil. shown lists the approvals already on screen.
func (c *Client) Events(ctx context.Context, alerts bool, alertsAfter *int64, shown []string) (Events, error) {
	var result Events
	params := url.Values{"wait": {strconv.Itoa(EventsWaitSeconds)}}
	if !alerts {
		params.Set("alerts", "0")
	} else if alertsAfter != nil {
		params.Set("alertsAfter", strconv.FormatInt(*alertsAfter, 10))
	}
	if len(shown) > 0 {
		params.Set("approvals", strings.Join(shown, ","))
	}
	err := c.requestURL(ctx, 0, http.MethodGet, c.WebURL("/api/beacon/events", params), nil, &result)
	if err == nil && result.Alerts != nil && (result.Alerts.Cursor < 0 || result.Alerts.Total < len(result.Alerts.Alerts)) {
		err = errors.New("server returned an invalid alert feed")
	}
	for _, approval := range result.Approvals {
		if err == nil && (!approvalID.MatchString(approval.ID) || len(approval.Choices) != 3 || !approval.ExpiresAt.After(approval.CreatedAt)) {
			err = errors.New("server returned an invalid approval")
		}
	}
	return result, err
}

// AnswerApproval records this device's answer and returns the request's status.
func (c *Client) AnswerApproval(ctx context.Context, id string, answer ApprovalAnswer) (string, error) {
	if !approvalID.MatchString(id) {
		return "", errors.New("invalid approval")
	}
	var result struct {
		Status string `json:"status"`
	}
	err := c.request(ctx, 0, http.MethodPost, "/api/beacon/approvals/"+id, answer, &result)
	return result.Status, err
}

func (c *Client) request(ctx context.Context, family int, method, path string, body any, result any) error {
	return c.requestURL(ctx, family, method, c.WebURL(path, nil), body, result)
}

func (c *Client) requestURL(ctx context.Context, family int, method, target string, body any, result any) error {
	client, ok := c.clients[family]
	if !ok {
		return errors.New("unsupported address family")
	}
	var reader io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(ctx, method, target, reader)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	var envelope struct {
		Success bool            `json:"success"`
		Data    json.RawMessage `json:"data"`
		Error   string          `json:"error"`
	}
	err = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&envelope)
	if err != nil {
		return &Error{Status: resp.StatusCode, Message: fmt.Sprintf("invalid server response (HTTP %d)", resp.StatusCode)}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || !envelope.Success {
		message := envelope.Error
		if message == "" {
			message = fmt.Sprintf("server returned HTTP %d", resp.StatusCode)
		}
		return &Error{Status: resp.StatusCode, Message: message}
	}
	if result != nil {
		if len(envelope.Data) == 0 || bytes.Equal(envelope.Data, []byte("null")) {
			return errors.New("server omitted response data")
		}
		if err := json.Unmarshal(envelope.Data, result); err != nil {
			return fmt.Errorf("invalid server response: %w", err)
		}
	}
	return nil
}
