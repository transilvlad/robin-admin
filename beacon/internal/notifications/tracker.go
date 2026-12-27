package notifications

import (
	"github.com/transilvlad/robin-admin/beacon/branding"
	"github.com/transilvlad/robin-admin/beacon/internal/app"
)

var (
	failedMessage    = "A known address could not be updated. " + branding.Name + " will retry; check status for details."
	changedMessage   = "Your known address has changed."
	recoveredMessage = branding.Name + " is connected again and your known address is up to date."
	updatedMessage   = "Your known address is up to date."
)

type Tracker struct {
	previous     app.State
	manual       bool
	manualNotice string
}

func (t *Tracker) Observe(state app.State) string {
	if sameDevice(t.previous, state) && !t.previous.Sync.LastAttempt.IsZero() &&
		(state.Sync.LastAttempt.IsZero() || state.Sync.LastAttempt.Before(t.previous.Sync.LastAttempt)) {
		return ""
	}
	notice := transition(t.previous, state)
	t.previous = state
	if t.manual && notice != "" {
		t.manualNotice = notice
		return ""
	}
	return notice
}

func (t *Tracker) BeginManualUpdate() {
	t.manual = true
	t.manualNotice = ""
}

func (t *Tracker) EndManualUpdate(success bool) string {
	t.manual = false
	notice := t.manualNotice
	t.manualNotice = ""
	if !success {
		return ""
	}
	if notice != "" {
		return notice
	}
	if t.previous.Sync.LastError != "" {
		return failedMessage
	}
	return updatedMessage
}

func transition(previous, current app.State) string {
	if !current.SignedIn || current.Sync.LastAttempt.IsZero() {
		return ""
	}
	if !sameDevice(previous, current) {
		if current.Sync.LastError != "" {
			return failedMessage
		}
		return ""
	}

	failed, wasFailed := current.Sync.LastError != "", previous.Sync.LastError != ""
	changed := addressChanged(previous, current)
	switch {
	case failed && !wasFailed && changed:
		return "Your known address has changed, but another address could not be updated. " + branding.Name + " will retry."
	case failed && !wasFailed:
		return failedMessage
	case !failed && wasFailed && changed:
		return branding.Name + " is connected again and your known address has changed."
	case !failed && wasFailed:
		return recoveredMessage
	case changed && failed:
		return "Your known address has changed. Check status for remaining update errors."
	case changed:
		return changedMessage
	default:
		return ""
	}
}

func sameDevice(previous, current app.State) bool {
	return previous.SignedIn && current.SignedIn &&
		previous.DeviceID == current.DeviceID && previous.Server == current.Server
}

func addressChanged(previous, current app.State) bool {
	if len(previous.Sync.Addresses) == 0 {
		return false
	}
	for family, address := range current.Sync.Addresses {
		old, exists := previous.Sync.Addresses[family]
		if !exists || old.IP != address.IP || old.Network != address.Network {
			return true
		}
	}
	return false
}
