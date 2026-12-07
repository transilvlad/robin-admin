package notifications

import (
	"reflect"
	"testing"

	"github.com/transilvlad/robin-admin/beacon/internal/api"
)

func TestAlertMessagesShowFewAlertsAndSummarizeBacklogs(t *testing.T) {
	alerts := []api.Alert{
		{Title: "Robin Admin alert", Body: "Mail relay down"},
		{Title: "Robin Admin recovery", Body: "Mail relay recovered"},
	}
	if got := AlertMessages(api.AlertFeed{Total: 0}); got != nil {
		t.Fatalf("empty feed produced %q", got)
	}
	want := []string{"Robin Admin alert: Mail relay down", "Robin Admin recovery: Mail relay recovered"}
	if got := AlertMessages(api.AlertFeed{Total: 2, Alerts: alerts}); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %q", got)
	}
	want = []string{"9 Robin Admin alerts since the last check. Latest: Robin Admin recovery: Mail relay recovered"}
	if got := AlertMessages(api.AlertFeed{Total: 9, Alerts: alerts}); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %q", got)
	}
}
