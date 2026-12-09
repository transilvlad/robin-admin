package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"strconv"
	"strings"
	"time"

	"github.com/ncruces/zenity"
	"github.com/transilvlad/robin-admin/beacon/internal/api"
	"github.com/transilvlad/robin-admin/beacon/internal/app"
)

const (
	denyLabel   = "Deny"
	reportLabel = "This wasn't me"
)

type approvalPrompt struct {
	cancel context.CancelFunc
}

// showApprovals opens a prompt for each new pending approval and closes
// prompts for approvals that are no longer pending.
func (ui *trayUI) showApprovals(state app.State, approvals []api.Approval) {
	ui.mu.Lock()
	defer ui.mu.Unlock()
	if ui.closing || !ui.latest.SignedIn || ui.latest.DeviceID != state.DeviceID {
		return
	}
	pending := make(map[string]bool, len(approvals))
	for _, approval := range approvals {
		pending[approval.ID] = true
		if ui.prompts[approval.ID] != nil {
			continue
		}
		// The server's clock decides the expiry; only the remaining time is used here.
		ttl := min(approval.ExpiresAt.Sub(approval.CreatedAt), 5*time.Minute)
		ctx, cancel := context.WithTimeout(ui.ctx, ttl)
		prompt := &approvalPrompt{cancel: cancel}
		ui.prompts[approval.ID] = prompt
		ui.wg.Add(1)
		go ui.runPrompt(ctx, prompt, state, approval)
	}
	for id, prompt := range ui.prompts {
		if !pending[id] {
			prompt.cancel()
			delete(ui.prompts, id)
		}
	}
}

func (ui *trayUI) closePromptsLocked() {
	for id, prompt := range ui.prompts {
		prompt.cancel()
		delete(ui.prompts, id)
	}
}

func (ui *trayUI) runPrompt(ctx context.Context, prompt *approvalPrompt, state app.State, approval api.Approval) {
	defer ui.wg.Done()
	defer func() {
		prompt.cancel()
		ui.mu.Lock()
		if ui.prompts[approval.ID] == prompt {
			delete(ui.prompts, approval.ID)
		}
		ui.mu.Unlock()
	}()
	answer, err := ui.askApproval(ctx, approval, state.Sync.Account)
	if ctx.Err() != nil {
		// Answered on another device, expired, or signed out.
		return
	}
	if err != nil {
		log.Printf("Robin Admin approval: %v", err)
		return
	}
	answerCtx, cancel := context.WithTimeout(ui.ctx, 30*time.Second)
	defer cancel()
	if _, err := ui.answerApproval(answerCtx, state.DeviceID, approval.ID, answer); err != nil {
		log.Printf("Robin Admin approval: %v", err)
		var apiErr *api.Error
		if !errors.As(err, &apiErr) || apiErr.Status != 409 {
			go showError(fmt.Errorf("could not send your answer: %w", err))
		}
	}
}

func approvalText(approval api.Approval, account string) string {
	lines := []string{
		fmt.Sprintf("%s is asking you to approve a sign-in.", approval.AppName),
		"",
		"Account: " + account,
		"From: " + approval.IP,
		"Time: " + approval.CreatedAt.Local().Format("15:04"),
	}
	if approval.Context != "" {
		lines = append(lines, "Details: "+approval.Context)
	}
	return strings.Join(append(lines, "", "Choose the number shown on the sign-in page."), "\n")
}

// approvalAnswer maps a dialog result to an answer; closing the dialog denies.
func approvalAnswer(choice string, err error) (api.ApprovalAnswer, error) {
	switch {
	case errors.Is(err, zenity.ErrExtraButton):
		return api.ApprovalAnswer{Decision: "report"}, nil
	case errors.Is(err, zenity.ErrCanceled):
		return api.ApprovalAnswer{Decision: "deny"}, nil
	case err != nil:
		return api.ApprovalAnswer{}, err
	}
	number, err := strconv.Atoi(choice)
	if err != nil {
		return api.ApprovalAnswer{Decision: "deny"}, nil
	}
	return api.ApprovalAnswer{Decision: "approve", Number: number}, nil
}

func askApproval(ctx context.Context, approval api.Approval, account string) (api.ApprovalAnswer, error) {
	items := make([]string, len(approval.Choices))
	for i, choice := range approval.Choices {
		items[i] = strconv.Itoa(choice)
	}
	choice, err := zenity.List(dialogText(approvalText(approval, account)), items,
		zenity.Title("Approve sign-in"), zenity.OKLabel("Approve"), zenity.CancelLabel(denyLabel),
		zenity.ExtraButton(reportLabel), zenity.DisallowEmpty(), zenity.Context(ctx))
	return approvalAnswer(choice, err)
}
