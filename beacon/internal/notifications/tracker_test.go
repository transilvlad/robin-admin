package notifications

import (
	"testing"
	"time"

	"github.com/transilvlad/robin-admin/beacon/internal/api"
	"github.com/transilvlad/robin-admin/beacon/internal/app"
	"github.com/transilvlad/robin-admin/beacon/internal/tracker"
)

func testState() app.State {
	now := time.Now()
	return app.State{
		SignedIn: true,
		Server:   "https://admin.example.test",
		DeviceID: "device",
		Sync: tracker.Snapshot{
			LastAttempt: now,
			LastSuccess: now,
			Addresses: map[int]api.Heartbeat{
				4: {IP: "203.0.113.1", Network: "203.0.113.1/32", ExpiresAt: now.Add(time.Hour)},
			},
		},
	}
}

func copyState(state app.State) app.State {
	addresses := make(map[int]api.Heartbeat, len(state.Sync.Addresses))
	for family, address := range state.Sync.Addresses {
		addresses[family] = address
	}
	state.Sync.Addresses = addresses
	return state
}

func TestNotificationsFollowStateTransitions(t *testing.T) {
	var notices Tracker
	state := testState()
	if got := notices.Observe(state); got != "" {
		t.Fatalf("initial connection should be quiet: %q", got)
	}

	renewed := copyState(state)
	address := renewed.Sync.Addresses[4]
	address.ExpiresAt = address.ExpiresAt.Add(time.Hour)
	renewed.Sync.Addresses[4] = address
	renewed.Sync.LastAttempt = renewed.Sync.LastAttempt.Add(time.Minute)
	if got := notices.Observe(renewed); got != "" {
		t.Fatalf("ordinary heartbeat should be quiet: %q", got)
	}

	changed := copyState(renewed)
	address = changed.Sync.Addresses[4]
	address.IP, address.Network = "203.0.113.2", "203.0.113.2/32"
	changed.Sync.Addresses[4] = address
	if got := notices.Observe(changed); got != changedMessage {
		t.Fatalf("changed address: %q", got)
	}
	if got := notices.Observe(changed); got != "" {
		t.Fatalf("unchanged address notified twice: %q", got)
	}

	failed := copyState(changed)
	failed.Sync.LastError = "network offline"
	if got := notices.Observe(failed); got != failedMessage {
		t.Fatalf("new failure: %q", got)
	}
	failed.Sync.LastError = "server unreachable"
	if got := notices.Observe(failed); got != "" {
		t.Fatalf("retry should not repeat failure notification: %q", got)
	}
	if got := notices.Observe(changed); got != recoveredMessage {
		t.Fatalf("recovery: %q", got)
	}
	if got := notices.Observe(changed); got != "" {
		t.Fatalf("recovery notified twice: %q", got)
	}
}

func TestNotificationsHandleFamiliesAndSessions(t *testing.T) {
	var notices Tracker
	state := testState()
	notices.Observe(state)

	withIPv6 := copyState(state)
	withIPv6.Sync.Addresses[6] = api.Heartbeat{IP: "2001:db8::1", Network: "2001:db8::/64"}
	if got := notices.Observe(withIPv6); got != changedMessage {
		t.Fatalf("new address family: %q", got)
	}
	prefixChanged := copyState(withIPv6)
	address := prefixChanged.Sync.Addresses[6]
	address.Network = "2001:db8::1/128"
	prefixChanged.Sync.Addresses[6] = address
	if got := notices.Observe(prefixChanged); got != changedMessage {
		t.Fatalf("changed network prefix: %q", got)
	}

	otherDevice := copyState(state)
	otherDevice.DeviceID = "another-device"
	if got := notices.Observe(otherDevice); got != "" {
		t.Fatalf("a new device should not inherit the previous baseline: %q", got)
	}
	notices.Observe(app.State{})
	otherDevice.Sync.LastError = "server unavailable"
	if got := notices.Observe(otherDevice); got != failedMessage {
		t.Fatalf("first update failure should be reported: %q", got)
	}
}

func TestManualUpdatesDoNotDuplicateNotifications(t *testing.T) {
	var notices Tracker
	state := testState()
	notices.Observe(state)

	notices.BeginManualUpdate()
	if got := notices.Observe(state); got != "" {
		t.Fatalf("ordinary manual update generated an automatic notice: %q", got)
	}
	if got := notices.EndManualUpdate(true); got != updatedMessage {
		t.Fatalf("manual confirmation: %q", got)
	}

	notices.BeginManualUpdate()
	changed := copyState(state)
	address := changed.Sync.Addresses[4]
	address.IP, address.Network = "203.0.113.2", "203.0.113.2/32"
	changed.Sync.Addresses[4] = address
	if got := notices.Observe(changed); got != "" {
		t.Fatalf("manual change should be deferred: %q", got)
	}
	if got := notices.EndManualUpdate(true); got != changedMessage {
		t.Fatalf("manual change: %q", got)
	}

	notices.BeginManualUpdate()
	failed := copyState(changed)
	failed.Sync.LastError = "offline"
	if got := notices.Observe(failed); got != "" {
		t.Fatalf("manual failure should be deferred: %q", got)
	}

	if got := notices.EndManualUpdate(false); got != "" {
		t.Fatalf("manual failure is already reported by a dialog: %q", got)
	}
	notices.BeginManualUpdate()
	if got := notices.EndManualUpdate(true); got != failedMessage {
		t.Fatalf("a partial failure should not report success: %q", got)
	}
}

func TestStaleSnapshotsDoNotRepeatNotifications(t *testing.T) {
	var notices Tracker
	state := testState()
	notices.Observe(state)
	changed := copyState(state)
	changed.Sync.LastAttempt = changed.Sync.LastAttempt.Add(time.Second)
	address := changed.Sync.Addresses[4]
	address.IP, address.Network = "203.0.113.2", "203.0.113.2/32"
	changed.Sync.Addresses[4] = address
	if got := notices.Observe(changed); got != changedMessage {
		t.Fatalf("changed address: %q", got)
	}
	if got := notices.Observe(state); got != "" {
		t.Fatalf("stale snapshot generated a notice: %q", got)
	}
	if got := notices.Observe(changed); got != "" {
		t.Fatalf("stale snapshot changed the notification baseline: %q", got)
	}
}
