package main

import (
	"context"
	"errors"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/ncruces/zenity"
	"github.com/transilvlad/robin-admin/beacon/internal/api"
	"github.com/transilvlad/robin-admin/beacon/internal/app"
)

func TestApprovalAnswer(t *testing.T) {
	failure := errors.New("no display")
	tests := []struct {
		choice string
		err    error
		want   api.ApprovalAnswer
		fails  bool
	}{
		{choice: "42", want: api.ApprovalAnswer{Decision: "approve", Number: 42}},
		{err: zenity.ErrCanceled, want: api.ApprovalAnswer{Decision: "deny"}},
		{err: zenity.ErrExtraButton, want: api.ApprovalAnswer{Decision: "report"}},
		{choice: "", want: api.ApprovalAnswer{Decision: "deny"}},
		{err: failure, fails: true},
	}
	for _, tc := range tests {
		got, err := approvalAnswer(tc.choice, tc.err)
		if got != tc.want || (err != nil) != tc.fails {
			t.Errorf("approvalAnswer(%q, %v) = %+v, %v", tc.choice, tc.err, got, err)
		}
	}
}

func TestApprovalText(t *testing.T) {
	text := approvalText(api.Approval{AppName: "Example app", IP: "203.0.113.5", Context: "Web sign-in", CreatedAt: time.Now()}, "user@example.test")
	for _, part := range []string{"Example app is asking", "user@example.test", "203.0.113.5", "Web sign-in", "number shown"} {
		if !strings.Contains(text, part) {
			t.Errorf("prompt text lacks %q:\n%s", part, text)
		}
	}
}

func approvalUI(ask func(context.Context, api.Approval, string) (api.ApprovalAnswer, error)) (*trayUI, chan api.ApprovalAnswer) {
	answers := make(chan api.ApprovalAnswer, 4)
	ui := &trayUI{
		ctx: context.Background(), prompts: map[string]*approvalPrompt{},
		latest:      app.State{SignedIn: true, DeviceID: "device-1"},
		askApproval: ask,
		answerApproval: func(_ context.Context, deviceID, id string, answer api.ApprovalAnswer) (string, error) {
			answers <- answer
			return "approved", nil
		},
	}
	return ui, answers
}

func pendingApproval(id string) api.Approval {
	now := time.Now()
	return api.Approval{ID: id, AppName: "Example app", Choices: []int{12, 47, 83}, CreatedAt: now, ExpiresAt: now.Add(2 * time.Minute)}
}

func TestApprovalPromptSendsAnswerOnce(t *testing.T) {
	asked := make(chan struct{}, 4)
	ui, answers := approvalUI(func(context.Context, api.Approval, string) (api.ApprovalAnswer, error) {
		asked <- struct{}{}
		return api.ApprovalAnswer{Decision: "approve", Number: 47}, nil
	})
	approval := pendingApproval("11111111-1111-4111-8111-111111111111")
	ui.showApprovals(ui.latest, []api.Approval{approval})
	ui.showApprovals(ui.latest, []api.Approval{approval})
	ui.wg.Wait()
	if len(asked) != 1 {
		t.Fatalf("asked %d times", len(asked))
	}
	if answer := <-answers; answer.Number != 47 {
		t.Fatalf("unexpected answer %+v", answer)
	}
	if len(ui.prompts) != 0 {
		t.Fatal("prompt was not removed after answering")
	}
}

func TestApprovalPromptClosesWhenAnsweredElsewhere(t *testing.T) {
	opened := make(chan struct{})
	ui, answers := approvalUI(func(ctx context.Context, _ api.Approval, _ string) (api.ApprovalAnswer, error) {
		close(opened)
		<-ctx.Done()
		return api.ApprovalAnswer{}, ctx.Err()
	})
	ui.showApprovals(ui.latest, []api.Approval{pendingApproval("22222222-2222-4222-8222-222222222222")})
	<-opened
	ui.showApprovals(ui.latest, nil)
	ui.wg.Wait()
	if len(answers) != 0 {
		t.Fatal("a closed prompt sent an answer")
	}
}

func TestApprovalPromptsIgnoreOtherDevices(t *testing.T) {
	ui, _ := approvalUI(func(context.Context, api.Approval, string) (api.ApprovalAnswer, error) {
		t.Error("prompted for another device")
		return api.ApprovalAnswer{}, nil
	})
	ui.showApprovals(app.State{SignedIn: true, DeviceID: "device-2"}, []api.Approval{pendingApproval("33333333-3333-4333-8333-333333333333")})
	ui.wg.Wait()
}

func TestDialogTextEscapesMarkupWhereRendered(t *testing.T) {
	text := `<span size="1">x</span> & co`
	want := text
	if runtime.GOOS != "windows" && runtime.GOOS != "darwin" {
		want = `&lt;span size="1"&gt;x&lt;/span&gt; &amp; co`
	}
	if got := dialogText(text); got != want {
		t.Fatalf("dialogText = %q, want %q", got, want)
	}
}
