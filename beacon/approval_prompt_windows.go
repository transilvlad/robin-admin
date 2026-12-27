//go:build windows

package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"runtime"
	"strings"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/transilvlad/robin-admin/beacon/branding"
)

// The approval prompt is a small window of its own on Windows: zenity's list and
// entry dialogs can't size, centre or enlarge the number field.

var (
	user32   = windows.NewLazySystemDLL("user32.dll")
	gdi32    = windows.NewLazySystemDLL("gdi32.dll")
	shell32  = windows.NewLazySystemDLL("shell32.dll")
	kernel32 = windows.NewLazySystemDLL("kernel32.dll")

	procAdjustWindowRectEx           = user32.NewProc("AdjustWindowRectEx")
	procCreateWindowExW              = user32.NewProc("CreateWindowExW")
	procDefWindowProcW               = user32.NewProc("DefWindowProcW")
	procDestroyIcon                  = user32.NewProc("DestroyIcon")
	procDestroyWindow                = user32.NewProc("DestroyWindow")
	procDispatchMessageW             = user32.NewProc("DispatchMessageW")
	procDrawTextW                    = user32.NewProc("DrawTextW")
	procGetDC                        = user32.NewProc("GetDC")
	procGetDpiForSystem              = user32.NewProc("GetDpiForSystem")
	procGetMessageW                  = user32.NewProc("GetMessageW")
	procGetSysColor                  = user32.NewProc("GetSysColor")
	procGetSysColorBrush             = user32.NewProc("GetSysColorBrush")
	procGetWindowTextW               = user32.NewProc("GetWindowTextW")
	procIsDialogMessageW             = user32.NewProc("IsDialogMessageW")
	procLoadCursorW                  = user32.NewProc("LoadCursorW")
	procMessageBeep                  = user32.NewProc("MessageBeep")
	procPostMessageW                 = user32.NewProc("PostMessageW")
	procPostQuitMessage              = user32.NewProc("PostQuitMessage")
	procRegisterClassExW             = user32.NewProc("RegisterClassExW")
	procReleaseDC                    = user32.NewProc("ReleaseDC")
	procSendMessageW                 = user32.NewProc("SendMessageW")
	procSetFocus                     = user32.NewProc("SetFocus")
	procSetForegroundWindow          = user32.NewProc("SetForegroundWindow")
	procSetThreadDpiAwarenessContext = user32.NewProc("SetThreadDpiAwarenessContext")
	procSetWindowTextW               = user32.NewProc("SetWindowTextW")
	procShowWindow                   = user32.NewProc("ShowWindow")
	procSystemParametersInfoW        = user32.NewProc("SystemParametersInfoW")
	procTranslateMessage             = user32.NewProc("TranslateMessage")
	procCreateFontW                  = gdi32.NewProc("CreateFontW")
	procDeleteObject                 = gdi32.NewProc("DeleteObject")
	procSelectObject                 = gdi32.NewProc("SelectObject")
	procSetBkMode                    = gdi32.NewProc("SetBkMode")
	procSetTextColor                 = gdi32.NewProc("SetTextColor")
	procExtractIconW                 = shell32.NewProc("ExtractIconW")
	procGetModuleHandleW             = kernel32.NewProc("GetModuleHandleW")
)

const (
	wsCaption         = 0x00C00000
	wsSysMenu         = 0x00080000
	wsChild           = 0x40000000
	wsVisible         = 0x10000000
	wsTabStop         = 0x00010000
	wsGroup           = 0x00020000
	wsExTopmost       = 0x00000008
	wsExDlgModal      = 0x00000001
	wsExClientEdge    = 0x00000200
	wsExControlParent = 0x00010000
	ssCenter          = 0x00000001
	ssNoPrefix        = 0x00000080
	esCenter          = 0x00000001
	esNumber          = 0x00002000
	bsDefPushButton   = 0x00000001

	wmDestroy        = 0x0002
	wmClose          = 0x0010
	wmSetFont        = 0x0030
	wmSetIcon        = 0x0080
	wmCommand        = 0x0111
	wmCtlColorStatic = 0x0138
	wmPromptCancel   = 0x8000 + 1
	emLimitText      = 0x00C5
	enChange         = 0x0300
	bnClicked        = 0

	idOK     = 1
	idCancel = 2
	idReport = 100
	idEdit   = 101

	colorWindow     = 5
	colorWindowText = 8
	colorGrayText   = 17
	errorTextColor  = 0x001C1CC4 // BGR

	fwNormal     = 400
	fwSemibold   = 600
	dtCalcRect   = 0x0400
	dtWordBreak  = 0x0010
	dtCenter     = 0x0001
	dtNoPrefix   = 0x0800
	dtSingleLine = 0x0020
)

type winRect struct{ left, top, right, bottom int32 }

type winMsg struct {
	hwnd    uintptr
	message uint32
	wParam  uintptr
	lParam  uintptr
	time    uint32
	pt      struct{ x, y int32 }
	private uint32
}

type wndClassEx struct {
	size       uint32
	style      uint32
	wndProc    uintptr
	clsExtra   int32
	wndExtra   int32
	instance   uintptr
	icon       uintptr
	cursor     uintptr
	background uintptr
	menuName   *uint16
	className  *uint16
	iconSm     uintptr
}

var (
	promptClassOnce sync.Once
	promptClassName *uint16
	promptClassErr  error
	promptWindows   sync.Map // hwnd -> *approvalWindow
)

type approvalWindow struct {
	hwnd, edit, errorLabel, summary uintptr
	result                          promptResult
	canceled                        bool
}

func promptApproval(ctx context.Context, details approvalDetails) (promptResult, error) {
	result, err := showApprovalWindow(ctx, details)
	if err != nil && ctx.Err() == nil && errors.Is(err, errPromptUnavailable) {
		log.Printf("approval window: %v; using a system dialog", err)
		return promptApprovalEntry(ctx, details)
	}
	return result, err
}

var errPromptUnavailable = errors.New("approval window unavailable")

func registerPromptClass() error {
	promptClassOnce.Do(func() {
		promptClassName = windows.StringToUTF16Ptr("RobinBeaconApproval")
		instance, _, _ := procGetModuleHandleW.Call(0)
		cursor, _, _ := procLoadCursorW.Call(0, 32512) // IDC_ARROW
		class := wndClassEx{
			wndProc:    windows.NewCallback(promptWndProc),
			instance:   instance,
			cursor:     cursor,
			background: colorWindow + 1,
			className:  promptClassName,
		}
		class.size = uint32(unsafe.Sizeof(class))
		if atom, _, err := procRegisterClassExW.Call(uintptr(unsafe.Pointer(&class))); atom == 0 {
			promptClassErr = fmt.Errorf("%w: register class: %v", errPromptUnavailable, err)
		}
	})
	return promptClassErr
}

func promptWndProc(hwnd, msg, wParam, lParam uintptr) uintptr {
	if value, ok := promptWindows.Load(hwnd); ok {
		if handled, ret := value.(*approvalWindow).handle(uint32(msg), wParam, lParam); handled {
			return ret
		}
	}
	ret, _, _ := procDefWindowProcW.Call(hwnd, msg, wParam, lParam)
	return ret
}

func (w *approvalWindow) handle(msg uint32, wParam, lParam uintptr) (bool, uintptr) {
	switch msg {
	case wmCommand:
		id, code := wParam&0xFFFF, (wParam>>16)&0xFFFF
		switch {
		case id == idEdit && code == enChange:
			setText(w.errorLabel, "")
		case id == idOK && code == bnClicked:
			if number, ok := parseApprovalNumber(windowText(w.edit)); ok {
				w.finish(promptResult{action: promptApprove, number: number})
			} else {
				setText(w.errorLabel, "Enter all six digits.")
				procMessageBeep.Call(0x30) // MB_ICONWARNING
				procSetFocus.Call(w.edit)
			}
		case id == idCancel && code == bnClicked:
			w.finish(promptResult{action: promptDeny})
		case id == idReport && code == bnClicked:
			w.finish(promptResult{action: promptReport})
		}
		return true, 0
	case wmClose:
		w.finish(promptResult{action: promptDeny})
		return true, 0
	case wmPromptCancel:
		w.canceled = true
		procDestroyWindow.Call(w.hwnd)
		return true, 0
	case wmCtlColorStatic:
		procSetBkMode.Call(wParam, 1) // TRANSPARENT
		color := uintptr(colorWindowText)
		if lParam == w.summary {
			color = colorGrayText
		}
		textColor, _, _ := procGetSysColor.Call(color)
		if lParam == w.errorLabel {
			textColor = errorTextColor
		}
		procSetTextColor.Call(wParam, textColor)
		brush, _, _ := procGetSysColorBrush.Call(colorWindow)
		return true, brush
	case wmDestroy:
		promptWindows.Delete(w.hwnd)
		procPostQuitMessage.Call(0)
		return true, 0
	}
	return false, 0
}

func (w *approvalWindow) finish(result promptResult) {
	w.result = result
	procDestroyWindow.Call(w.hwnd)
}

// promptLayout positions everything in pixels for the window's DPI.
type promptLayout struct {
	dpi                             int32
	titleFont, bodyFont, numberFont uintptr
	clientWidth, clientHeight       int32
}

func (l *promptLayout) px(dips int32) int32 { return dips * l.dpi / 96 }

func createFont(points, weight, dpi int32) uintptr {
	face := windows.StringToUTF16Ptr("Segoe UI")
	height := -(points * dpi / 72)
	font, _, _ := procCreateFontW.Call(uintptr(height), 0, 0, 0, uintptr(weight), 0, 0, 0,
		1 /* DEFAULT_CHARSET */, 0, 0, 5 /* CLEARTYPE_QUALITY */, 0, uintptr(unsafe.Pointer(face)))
	return font
}

func showApprovalWindow(ctx context.Context, details approvalDetails) (promptResult, error) {
	// The window and its message loop must stay on one OS thread.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := registerPromptClass(); err != nil {
		return promptResult{}, err
	}
	if procSetThreadDpiAwarenessContext.Find() == nil {
		procSetThreadDpiAwarenessContext.Call(^uintptr(3)) // per-monitor aware v2
	}
	layout := promptLayout{dpi: 96}
	if procGetDpiForSystem.Find() == nil {
		if dpi, _, _ := procGetDpiForSystem.Call(); dpi > 0 {
			layout.dpi = int32(dpi)
		}
	}
	layout.titleFont = createFont(15, fwSemibold, layout.dpi)
	layout.bodyFont = createFont(10, fwNormal, layout.dpi)
	layout.numberFont = createFont(24, fwSemibold, layout.dpi)
	defer func() {
		for _, font := range []uintptr{layout.titleFont, layout.bodyFont, layout.numberFont} {
			procDeleteObject.Call(font)
		}
	}()

	margin, width := layout.px(32), layout.px(420)
	textWidth := width - 2*margin
	screen, _, _ := procGetDC.Call(0)
	measure := func(font uintptr, text string, flags uintptr) winRect {
		old, _, _ := procSelectObject.Call(screen, font)
		r := winRect{right: textWidth}
		procDrawTextW.Call(screen, uintptr(unsafe.Pointer(utf16(text))), ^uintptr(0), uintptr(unsafe.Pointer(&r)),
			dtCalcRect|dtNoPrefix|flags)
		procSelectObject.Call(screen, old)
		return r
	}
	body := strings.Join(details.lines, "\n")
	titleHeight := measure(layout.titleFont, details.title, dtWordBreak|dtCenter).bottom
	summaryHeight := measure(layout.bodyFont, details.summary, dtWordBreak|dtCenter).bottom
	bodyHeight := measure(layout.bodyFont, body, dtWordBreak|dtCenter).bottom
	instructionHeight := measure(layout.bodyFont, approvalInstruction, dtWordBreak|dtCenter).bottom
	lineHeight := measure(layout.bodyFont, "Ag", dtSingleLine).bottom
	numberHeight := measure(layout.numberFont, "0", dtSingleLine).bottom + layout.px(14)
	buttonLabels := []string{"Approve", denyLabel, reportLabel}
	buttonWidths := make([]int32, len(buttonLabels))
	buttonsWidth := layout.px(8) * int32(len(buttonLabels)-1)
	for i, label := range buttonLabels {
		buttonWidths[i] = max(layout.px(96), measure(layout.bodyFont, label, dtSingleLine).right+layout.px(28))
		buttonsWidth += buttonWidths[i]
	}
	procReleaseDC.Call(0, screen)

	// Vertical layout, top to bottom.
	y := layout.px(24)
	titleTop := y
	y += titleHeight + layout.px(6)
	summaryTop := y
	y += summaryHeight + layout.px(14)
	bodyTop := y
	y += bodyHeight + layout.px(20)
	instructionTop := y
	y += instructionHeight + layout.px(10)
	numberTop, numberWidth := y, layout.px(220)
	y += numberHeight + layout.px(6)
	errorTop := y
	y += lineHeight + layout.px(10)
	buttonTop, buttonHeight := y, layout.px(32)
	y += buttonHeight + layout.px(24)

	style := uintptr(wsCaption | wsSysMenu)
	exStyle := uintptr(wsExTopmost | wsExDlgModal | wsExControlParent)
	frame := winRect{right: width, bottom: y}
	procAdjustWindowRectEx.Call(uintptr(unsafe.Pointer(&frame)), style, 0, exStyle)
	outerWidth, outerHeight := frame.right-frame.left, frame.bottom-frame.top
	var work winRect
	procSystemParametersInfoW.Call(0x0030 /* SPI_GETWORKAREA */, 0, uintptr(unsafe.Pointer(&work)), 0)
	left := work.left + (work.right-work.left-outerWidth)/2
	top := work.top + (work.bottom-work.top-outerHeight)/2

	instance, _, _ := procGetModuleHandleW.Call(0)
	hwnd, _, err := procCreateWindowExW.Call(exStyle, uintptr(unsafe.Pointer(promptClassName)),
		uintptr(unsafe.Pointer(utf16(branding.Name))), style,
		uintptr(left), uintptr(top), uintptr(outerWidth), uintptr(outerHeight), 0, 0, instance, 0)
	if hwnd == 0 {
		return promptResult{}, fmt.Errorf("%w: create window: %v", errPromptUnavailable, err)
	}
	w := &approvalWindow{hwnd: hwnd}
	promptWindows.Store(hwnd, w)

	child := func(class, text string, style, exStyle uintptr, id int, x, y, width, height int32, font uintptr) uintptr {
		control, _, _ := procCreateWindowExW.Call(exStyle, uintptr(unsafe.Pointer(utf16(class))),
			uintptr(unsafe.Pointer(utf16(text))), wsChild|wsVisible|style,
			uintptr(x), uintptr(y), uintptr(width), uintptr(height), hwnd, uintptr(id), instance, 0)
		procSendMessageW.Call(control, wmSetFont, font, 1)
		return control
	}
	label := ssCenter | ssNoPrefix
	child("STATIC", details.title, uintptr(label), 0, 0, margin, titleTop, textWidth, titleHeight, layout.titleFont)
	w.summary = child("STATIC", details.summary, uintptr(label), 0, 0, margin, summaryTop, textWidth, summaryHeight, layout.bodyFont)
	child("STATIC", body, uintptr(label), 0, 0, margin, bodyTop, textWidth, bodyHeight, layout.bodyFont)
	child("STATIC", approvalInstruction, uintptr(label), 0, 0, margin, instructionTop, textWidth, instructionHeight, layout.bodyFont)
	w.edit = child("EDIT", "", esCenter|esNumber|wsTabStop|wsGroup, wsExClientEdge, idEdit,
		(width-numberWidth)/2, numberTop, numberWidth, numberHeight, layout.numberFont)
	procSendMessageW.Call(w.edit, emLimitText, 6, 0)
	w.errorLabel = child("STATIC", "", uintptr(label), 0, 0, margin, errorTop, textWidth, lineHeight, layout.bodyFont)
	x := (width - buttonsWidth) / 2
	for i, id := range []int{idOK, idCancel, idReport} {
		buttonStyle := uintptr(wsTabStop)
		if id == idOK {
			buttonStyle |= bsDefPushButton | wsGroup
		}
		child("BUTTON", buttonLabels[i], buttonStyle, 0, id, x, buttonTop, buttonWidths[i], buttonHeight, layout.bodyFont)
		x += buttonWidths[i] + layout.px(8)
	}

	if exe, err := os.Executable(); err == nil {
		if icon, _, _ := procExtractIconW.Call(instance, uintptr(unsafe.Pointer(utf16(exe))), 0); icon > 1 {
			procSendMessageW.Call(hwnd, wmSetIcon, 0, icon)
			procSendMessageW.Call(hwnd, wmSetIcon, 1, icon)
			defer procDestroyIcon.Call(icon)
		}
	}

	procShowWindow.Call(hwnd, 5) // SW_SHOW
	procSetForegroundWindow.Call(hwnd)
	procSetFocus.Call(w.edit)

	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			procPostMessageW.Call(hwnd, wmPromptCancel, 0, 0)
		case <-done:
		}
	}()

	var msg winMsg
	for {
		ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(ret) <= 0 {
			break
		}
		if handled, _, _ := procIsDialogMessageW.Call(hwnd, uintptr(unsafe.Pointer(&msg))); handled != 0 {
			continue
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		procDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
	}
	if w.canceled {
		return promptResult{}, ctx.Err()
	}
	return w.result, nil
}

// utf16 converts text for Win32, dropping NULs that would cut it short.
func utf16(text string) *uint16 {
	return windows.StringToUTF16Ptr(strings.ReplaceAll(text, "\x00", ""))
}

func setText(hwnd uintptr, text string) {
	procSetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(utf16(text))))
}

func windowText(hwnd uintptr) string {
	buf := make([]uint16, 32)
	n, _, _ := procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	return windows.UTF16ToString(buf[:n])
}
