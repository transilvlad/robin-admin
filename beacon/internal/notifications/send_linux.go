//go:build linux

package notifications

import (
	"context"
	"fmt"

	"github.com/godbus/dbus/v5"

	"github.com/transilvlad/robin-admin/beacon/branding"
)

func Send(ctx context.Context, message string) error {
	conn, err := dbus.ConnectSessionBus(dbus.WithContext(ctx))
	if err != nil {
		return fmt.Errorf("connect to the desktop notification service: %w", err)
	}
	defer conn.Close()

	var id uint32
	err = conn.Object("org.freedesktop.Notifications", "/org/freedesktop/Notifications").
		CallWithContext(ctx, "org.freedesktop.Notifications.Notify", 0,
			branding.Name, uint32(0), "robin-beacon", branding.Name, message,
			[]string{}, map[string]dbus.Variant{}, int32(-1)).Store(&id)
	if err != nil {
		return fmt.Errorf("show desktop notification: %w", err)
	}
	return nil
}
