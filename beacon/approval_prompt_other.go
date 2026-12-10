//go:build !windows

package main

import "context"

func promptApproval(ctx context.Context, details approvalDetails) (promptResult, error) {
	return promptApprovalEntry(ctx, details)
}
