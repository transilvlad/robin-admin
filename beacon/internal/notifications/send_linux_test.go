//go:build linux

package notifications

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/godbus/dbus/v5"

	"github.com/transilvlad/robin-admin/beacon/branding"
)

type testNotificationService struct {
	messages chan string
}

func (s *testNotificationService) Notify(app string, _ uint32, _ string, title, body string, _ []string, _ map[string]dbus.Variant, _ int32) (uint32, *dbus.Error) {
	if app != branding.Name || title != branding.Name {
		return 0, dbus.MakeFailedError(errors.New("unexpected notification identity"))
	}
	if body == "reject" {
		return 0, dbus.MakeFailedError(errors.New("notification rejected"))
	}
	s.messages <- body
	return 1, nil
}

func TestSendOnIsolatedSessionBus(t *testing.T) {
	if os.Getenv("BEACON_TEST_ISOLATED_DBUS") != "1" {
		t.Skip("requires an isolated session D-Bus")
	}
	conn, err := dbus.ConnectSessionBus()
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	service := &testNotificationService{messages: make(chan string, 1)}
	if err := conn.Export(service, "/org/freedesktop/Notifications", "org.freedesktop.Notifications"); err != nil {
		t.Fatal(err)
	}
	reply, err := conn.RequestName("org.freedesktop.Notifications", dbus.NameFlagDoNotQueue)
	if err != nil || reply != dbus.RequestNameReplyPrimaryOwner {
		t.Fatalf("could not own isolated notification service: reply=%v err=%v", reply, err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := Send(ctx, "known address changed"); err != nil {
		t.Fatal(err)
	}
	select {
	case message := <-service.messages:
		if message != "known address changed" {
			t.Fatalf("unexpected message: %q", message)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if err := Send(ctx, "reject"); err == nil {
		t.Fatal("notification service errors must be reported")
	}
}
