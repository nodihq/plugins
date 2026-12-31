package main

import (
	"context"
	"unsafe"

	"github.com/nodihq/sdk"
	"golang.org/x/sys/windows"
)

const (
	wmClose = 0x0010
	gwOwner = 4
)

var (
	user32              = windows.NewLazySystemDLL("user32.dll")
	postMessage         = user32.NewProc("PostMessageW")
	getWindow           = user32.NewProc("GetWindow")
	closeWindowCallback = windows.NewCallback(closeWindow)
	noWindow            = &nodi.Error{Code: nodi.CodeInvalidInput, Message: "This process has no windows. Only Force end is available."}
)

type closeRequest struct {
	pid  uint32
	sent bool
	err  error
}

// EnumWindows calls this synchronously for top-level windows only. Use one
// callback for every request since Windows callbacks cannot be unregistered.
func closeWindow(hwnd windows.HWND, data unsafe.Pointer) uintptr {
	request := (*closeRequest)(data)
	var owner uint32
	if _, err := windows.GetWindowThreadProcessId(hwnd, &owner); err == nil && owner == request.pid {
		// Hidden and owned windows are helpers, such as input methods and tray icons.
		if parent, _, _ := getWindow.Call(uintptr(hwnd), gwOwner); parent != 0 || !windows.IsWindowVisible(hwnd) {
			return 1
		}
		// Posting lets the application display a save prompt without blocking us.
		if ok, _, err := postMessage.Call(uintptr(hwnd), wmClose, 0, 0); ok != 0 {
			request.sent = true
		} else if err != windows.ERROR_INVALID_WINDOW_HANDLE {
			request.err = err
		}
	}
	return 1
}

func endProcess(ctx context.Context, req target) error {
	access := uint32(windows.PROCESS_QUERY_LIMITED_INFORMATION)
	if req.Force {
		access |= windows.PROCESS_TERMINATE
	}
	// Use the same handle for the creation time and termination, even if
	// the system reuses the numeric PID in between.
	h, err := windows.OpenProcess(access, false, uint32(req.PID))
	if err == windows.ERROR_INVALID_PARAMETER {
		return gone
	}
	if err != nil {
		return err
	}
	defer windows.CloseHandle(h)
	var created, exit, kernel, user windows.Filetime
	if err := windows.GetProcessTimes(h, &created, &exit, &kernel, &user); err != nil {
		return err
	}
	if created.Nanoseconds()/1e6 != req.Started || exit.HighDateTime != 0 {
		return gone
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if req.Force {
		return windows.TerminateProcess(h, 1)
	}
	request := closeRequest{pid: uint32(req.PID)}
	if err := windows.EnumWindows(closeWindowCallback, unsafe.Pointer(&request)); err != nil {
		return err
	}
	if request.err != nil {
		return request.err
	}
	if !request.sent {
		return noWindow
	}
	return nil
}
