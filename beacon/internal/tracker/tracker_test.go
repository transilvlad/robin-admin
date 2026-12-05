package tracker

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/transilvlad/robin-admin/beacon/internal/api"
)

type fakeHeartbeater struct {
	responses map[int]api.Heartbeat
	errors    map[int]error
}

func (f fakeHeartbeater) Heartbeat(_ context.Context, family int, _ string) (api.Heartbeat, error) {
	return f.responses[family], f.errors[family]
}

func TestSyncAcceptsAvailableFamilyAndRetainsLeases(t *testing.T) {
	tk := &Tracker{
		client: fakeHeartbeater{
			responses: map[int]api.Heartbeat{4: {DeviceID: "device", Family: 4, IP: "203.0.113.1", HeartbeatSeconds: 120}},
			errors:    map[int]error{6: errors.New("no IPv6")},
		},
		deviceID: "device", snapshot: Snapshot{Addresses: make(map[int]api.Heartbeat)},
	}
	err, next := tk.sync(context.Background())
	if err != nil || next != 120*time.Second {
		t.Fatalf("available IPv4 should succeed: %v, %v", err, next)
	}
	if tk.Snapshot().Addresses[4].IP != "203.0.113.1" {
		t.Fatal("IPv4 lease not retained")
	}
}

func TestSyncRejectsAnotherDeviceAndReportsFailures(t *testing.T) {
	tk := &Tracker{
		client: fakeHeartbeater{
			responses: map[int]api.Heartbeat{4: {DeviceID: "other"}},
			errors:    map[int]error{6: errors.New("network offline")},
		},
		deviceID: "device", snapshot: Snapshot{Addresses: make(map[int]api.Heartbeat)},
	}
	err, next := tk.sync(context.Background())
	if err == nil || next <= 0 || tk.Snapshot().LastError == "" {
		t.Fatalf("expected a visible retryable error: %v, %v", err, next)
	}
}
