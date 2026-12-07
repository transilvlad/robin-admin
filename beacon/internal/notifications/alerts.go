package notifications

import (
	"fmt"
	"strings"

	"github.com/transilvlad/robin-admin/beacon/internal/api"
)

const (
	AlertsEnabledMessage = "Robin Admin alerts are enabled."
	maxAlertNotices      = 3
)

// AlertMessages shows a few recent alerts individually and summarizes larger backlogs.
func AlertMessages(feed api.AlertFeed) []string {
	if len(feed.Alerts) == 0 {
		return nil
	}
	latest := feed.Alerts[len(feed.Alerts)-1]
	if feed.Total > maxAlertNotices || feed.Total > len(feed.Alerts) {
		return []string{fmt.Sprintf("%d Robin Admin alerts since the last check. Latest: %s", feed.Total, alertText(latest))}
	}
	messages := make([]string, 0, len(feed.Alerts))
	for _, alert := range feed.Alerts {
		messages = append(messages, alertText(alert))
	}
	return messages
}

func alertText(alert api.Alert) string {
	title := strings.TrimSpace(alert.Title)
	body := strings.TrimSpace(alert.Body)
	switch {
	case title == "":
		return body
	case body == "":
		return title
	default:
		return title + ": " + body
	}
}
