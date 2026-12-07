package tracker

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"net"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/transilvlad/robin-admin/beacon/internal/api"
)

type Heartbeater interface {
	Heartbeat(context.Context, int, string) (api.Heartbeat, error)
}

type Snapshot struct {
	Account         string
	Addresses       map[int]api.Heartbeat
	AutoUpdate      bool
	UpdateURL       string
	ServerVersion   *string
	AlertsAvailable bool
	LastAttempt     time.Time
	LastSuccess     time.Time
	NextUpdate      time.Time
	LastError       string
}

type Tracker struct {
	client   Heartbeater
	deviceID string
	version  string
	onChange func(Snapshot)
	requests chan chan error
	cancel   context.CancelFunc
	done     chan struct{}

	mu       sync.RWMutex
	snapshot Snapshot
	failures int
}

func Start(parent context.Context, client Heartbeater, deviceID, version string, onChange func(Snapshot)) *Tracker {
	ctx, cancel := context.WithCancel(parent)
	t := &Tracker{
		client: client, deviceID: deviceID, version: version, onChange: onChange,
		requests: make(chan chan error), cancel: cancel, done: make(chan struct{}),
		snapshot: Snapshot{Addresses: make(map[int]api.Heartbeat)},
	}
	go t.run(ctx)
	return t
}

func (t *Tracker) Stop() {
	t.cancel()
	<-t.done
}

func (t *Tracker) Snapshot() Snapshot {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return copySnapshot(t.snapshot)
}

func copySnapshot(snapshot Snapshot) Snapshot {
	copy := snapshot
	copy.Addresses = make(map[int]api.Heartbeat, len(snapshot.Addresses))
	for family, address := range snapshot.Addresses {
		copy.Addresses[family] = address
	}
	return copy
}

// UpdateNow waits for a new server heartbeat rather than reporting a cached status.
func (t *Tracker) UpdateNow(ctx context.Context) error {
	reply := make(chan error, 1)
	select {
	case t.requests <- reply:
	case <-t.done:
		return errors.New("Beacon is not running")
	case <-ctx.Done():
		return ctx.Err()
	}
	select {
	case err := <-reply:
		return err
	case <-t.done:
		return errors.New("Beacon is not running")
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (t *Tracker) run(ctx context.Context) {
	defer close(t.done)
	timer := time.NewTimer(0)
	defer timer.Stop()
	poll := time.NewTicker(30 * time.Second)
	defer poll.Stop()
	fingerprint := networkFingerprint()
	lastTick := time.Now()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			_, next := t.sync(ctx)
			timer.Reset(next)
		case reply := <-t.requests:
			err, next := t.sync(ctx)
			reply <- err
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			timer.Reset(next)
		case <-poll.C:
			now := time.Now()
			current := networkFingerprint()
			changed := current != fingerprint || now.Unix()-lastTick.Unix() > 65
			fingerprint, lastTick = current, now
			if changed {
				_, next := t.sync(ctx)
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				timer.Reset(next)
			}
		}
	}
}

func (t *Tracker) sync(ctx context.Context) (error, time.Duration) {
	type result struct {
		family int
		data   api.Heartbeat
		err    error
	}
	results := make(chan result, 2)
	for _, family := range []int{4, 6} {
		go func(family int) {
			data, err := t.client.Heartbeat(ctx, family, t.version)
			if err == nil && data.DeviceID != t.deviceID {
				err = errors.New("server returned a different device ID")
			}
			results <- result{family, data, err}
		}(family)
	}
	var succeeded []api.Heartbeat
	var failed []result
	for range 2 {
		response := <-results
		if response.err != nil {
			failed = append(failed, response)
		} else {
			succeeded = append(succeeded, response.data)
		}
	}
	now := time.Now()
	t.mu.Lock()
	t.snapshot.LastAttempt = now
	var failure error
	var delay time.Duration
	if len(succeeded) == 0 {
		t.failures++
		messages := make([]string, 0, len(failed))
		for _, item := range failed {
			messages = append(messages, fmt.Sprintf("IPv%d: %v", item.family, item.err))
		}
		sort.Strings(messages)
		failure = errors.New(strings.Join(messages, "; "))
		t.snapshot.LastError = failure.Error()
		delay = backoff(t.failures)
	} else {
		t.failures = 0
		t.snapshot.LastSuccess = now
		t.snapshot.LastError = ""
		delay = 5 * time.Minute
		for _, data := range succeeded {
			t.snapshot.Addresses[data.Family] = data
			t.snapshot.Account = data.Account.Email
			t.snapshot.AutoUpdate = data.AutoUpdate
			t.snapshot.UpdateURL = data.UpdateBaseURL
			t.snapshot.ServerVersion = data.ServerVersion
			t.snapshot.AlertsAvailable = data.AlertsAvailable
			interval := time.Duration(data.HeartbeatSeconds) * time.Second
			if interval < 30*time.Second {
				interval = 30 * time.Second
			}
			if interval < delay {
				delay = interval
			}
		}
		for _, item := range failed {
			if old, exists := t.snapshot.Addresses[item.family]; exists && old.ExpiresAt.After(now) {
				t.snapshot.LastError = fmt.Sprintf("IPv%d could not be refreshed: %v", item.family, item.err)
			}
		}
	}
	t.snapshot.NextUpdate = now.Add(delay)
	snapshot := copySnapshot(t.snapshot)
	t.mu.Unlock()
	if t.onChange != nil {
		t.onChange(snapshot)
	}
	return failure, delay
}

func backoff(failures int) time.Duration {
	delay := 5 * time.Second
	for i := 1; i < failures && delay < 5*time.Minute; i++ {
		delay *= 2
	}
	if delay > 5*time.Minute {
		delay = 5 * time.Minute
	}
	return time.Duration(float64(delay) * (0.8 + rand.Float64()*0.4))
}

func networkFingerprint() string {
	interfaces, err := net.Interfaces()
	if err != nil {
		return ""
	}
	var values []string
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addresses, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, address := range addresses {
			values = append(values, iface.Name+"="+address.String())
		}
	}
	sort.Strings(values)
	return strings.Join(values, ";")
}
