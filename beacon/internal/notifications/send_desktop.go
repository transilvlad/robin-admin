//go:build darwin

package notifications

import (
	"context"
	"fmt"

	"github.com/ncruces/zenity"
)

func Send(ctx context.Context, message string) error {
	if err := zenity.Notify(message, zenity.Title("Robin Beacon"), zenity.Context(ctx)); err != nil {
		return fmt.Errorf("show desktop notification: %w", err)
	}
	return nil
}
