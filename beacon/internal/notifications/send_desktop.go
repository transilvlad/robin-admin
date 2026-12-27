//go:build darwin

package notifications

import (
	"context"
	"fmt"

	"github.com/ncruces/zenity"

	"github.com/transilvlad/robin-admin/beacon/branding"
)

func Send(ctx context.Context, message string) error {
	if err := zenity.Notify(message, zenity.Title(branding.Name), zenity.Context(ctx)); err != nil {
		return fmt.Errorf("show desktop notification: %w", err)
	}
	return nil
}
