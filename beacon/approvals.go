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
	// done keeps a prompt that was answered, or could not be shown, until its
	// request is no longer listed: an update already on its way when the answer
	// was sent must not ask again.
	done bool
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
		if ui.prompts[approval.ID] == prompt && !prompt.done {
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
		ui.finishPrompt(prompt)
		go ui.reportError(fmt.Errorf("could not show the approval request from %s. Answer it on another device, or sign in again: %w", approval.AppName, err))
		return
	}
	answerCtx, cancel := context.WithTimeout(ui.ctx, 30*time.Second)
	defer cancel()
	if _, err := ui.answerApproval(answerCtx, state.DeviceID, approval.ID, answer); err != nil {
		log.Printf("Robin Admin approval: %v", err)
		var apiErr *api.Error
		if !errors.As(err, &apiErr) || apiErr.Status != 409 {
			// The next update asks again.
			go ui.reportError(fmt.Errorf("could not send your answer: %w", err))
			return
		}
	}
	ui.finishPrompt(prompt)
}

func (ui *trayUI) finishPrompt(prompt *approvalPrompt) {
	ui.mu.Lock()
	defer ui.mu.Unlock()
	prompt.done = true
}

// approvalDetails is what a prompt shows about an approval request.
type approvalDetails struct {
	title   string
	summary string
	lines   []string
}

func describeApproval(approval api.Approval, account string) approvalDetails {
	lines := []string{
		"Account: " + account,
		fmt.Sprintf("From %s at %s", approval.IP, approval.CreatedAt.Local().Format("15:04")),
	}
	// "Sign-in" is what Robin Admin sends for its own sign-ins: the summary says that already.
	if approval.Context != "" && approval.Context != "Sign-in" {
		lines = append(lines, "Details: "+approval.Context)
	}
	return approvalDetails{
		title:   "Approve sign-in",
		summary: fmt.Sprintf("%s is asking you to approve a sign-in.", approval.AppName),
		lines:   lines,
	}
}

const approvalInstruction = "Type the six-digit number shown on the sign-in page."

// approvalText is the plain-text form of a prompt, for system dialogs.
func approvalText(details approvalDetails) string {
	return strings.Join(append(append([]string{details.summary, ""}, details.lines...), "", approvalInstruction), "\n")
}

type promptAction int

const (
	promptApprove promptAction = iota
	promptDeny
	promptReport
)

type promptResult struct {
	action promptAction
	number int
}

// parseApprovalNumber accepts six digits, with optional spaces, as the sign-in page shows them.
func parseApprovalNumber(text string) (int, bool) {
	digits := strings.Join(strings.Fields(text), "")
	if len(digits) != 6 || digits[0] == '0' {
		return 0, false
	}
	number, err := strconv.Atoi(digits)
	if err != nil || number < 100000 {
		return 0, false
	}
	return number, true
}

func approvalAnswer(result promptResult) api.ApprovalAnswer {
	switch result.action {
	case promptApprove:
		return api.ApprovalAnswer{Decision: "approve", Number: result.number}
	case promptReport:
		return api.ApprovalAnswer{Decision: "report"}
	default:
		return api.ApprovalAnswer{Decision: "deny"}
	}
}

func askApproval(ctx context.Context, approval api.Approval, account string) (api.ApprovalAnswer, error) {
	result, err := promptApproval(ctx, describeApproval(approval, account))
	if err != nil {
		return api.ApprovalAnswer{}, err
	}
	return approvalAnswer(result), nil
}

// promptApprovalEntry asks in a system text-entry dialog, again until six digits
// are typed. Closing the dialog denies.
func promptApprovalEntry(ctx context.Context, details approvalDetails) (promptResult, error) {
	notice := ""
	for {
		text, err := zenity.Entry(dialogText(approvalText(details)+notice), zenity.Title(details.title),
			zenity.OKLabel("Approve"), zenity.CancelLabel(denyLabel), zenity.ExtraButton(reportLabel), zenity.Context(ctx))
		switch {
		case errors.Is(err, zenity.ErrExtraButton):
			return promptResult{action: promptReport}, nil
		case errors.Is(err, zenity.ErrCanceled):
			return promptResult{action: promptDeny}, nil
		case err != nil:
			return promptResult{}, err
		}
		if number, ok := parseApprovalNumber(text); ok {
			return promptResult{action: promptApprove, number: number}, nil
		}
		notice = "\n\nEnter all six digits."
	}
}
