//go:build windows

package main

import (
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const (
	createBreakawayFromJob  = 0x01000000
	createNewProcessGroup   = 0x00000200
	detachedProcess         = 0x00000008
	errorPipeBusy           = syscall.Errno(231)
	processQueryLimitedInfo = 0x1000
)

var (
	kernel32                   = syscall.NewLazyDLL("kernel32.dll")
	procQueryFullProcessImageW = kernel32.NewProc("QueryFullProcessImageNameW")
)

// dialPipe opens the app's named pipe. A busy pipe (another helper connecting) is retried briefly.
func dialPipe(pipe string) (io.ReadWriteCloser, error) {
	for i := 0; ; i++ {
		f, err := os.OpenFile(pipe, os.O_RDWR, 0)
		if err == nil {
			return f, nil
		}
		if !errors.Is(err, errorPipeBusy) || i >= 20 {
			return nil, err
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// launchApp starts Downloader in the background (tray only). The browser runs this helper inside
// a job object that may end every process in it when the helper exits, so the app is started
// outside that job where the browser allows it.
func launchApp(app AppInfo) error {
	if app.Exe == "" {
		return errors.New("no app path")
	}
	start := func(flags uint32) error {
		cmd := exec.Command(app.Exe, append(append([]string{}, app.Args...), "--hidden")...)
		cmd.Dir = filepath.Dir(app.Exe)
		cmd.Env = os.Environ()
		for k, v := range app.Env {
			cmd.Env = append(cmd.Env, k+"="+v)
		}
		cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: flags}
		if err := cmd.Start(); err != nil {
			return err
		}
		return cmd.Process.Release()
	}
	base := uint32(detachedProcess | createNewProcessGroup)
	if err := start(base | createBreakawayFromJob); err == nil {
		return nil
	}
	// The job doesn't allow breaking away: start it inside (it may then close with the helper,
	// in which case the next click starts it again).
	return start(base)
}

// detectBrowser walks up from this process to the browser that started it. Chromium starts
// native-messaging hosts through cmd.exe, so the browser is usually the grandparent.
func detectBrowser() string {
	snap, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return ""
	}
	defer syscall.CloseHandle(snap)
	parent := map[uint32]uint32{}
	var e syscall.ProcessEntry32
	e.Size = uint32(unsafe.Sizeof(e))
	for err = syscall.Process32First(snap, &e); err == nil; err = syscall.Process32Next(snap, &e) {
		parent[e.ProcessID] = e.ParentProcessID
	}
	pid := uint32(os.Getpid())
	for i := 0; i < 6; i++ {
		pp, ok := parent[pid]
		if !ok || pp == 0 || pp == pid {
			return ""
		}
		pid = pp
		if id := browserID(imagePath(pid)); id != "" {
			return id
		}
	}
	return ""
}

func imagePath(pid uint32) string {
	h, err := syscall.OpenProcess(processQueryLimitedInfo, false, pid)
	if err != nil {
		return ""
	}
	defer syscall.CloseHandle(h)
	buf := make([]uint16, syscall.MAX_LONG_PATH)
	n := uint32(len(buf))
	r, _, _ := procQueryFullProcessImageW.Call(uintptr(h), 0, uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&n)))
	if r == 0 {
		return ""
	}
	return syscall.UTF16ToString(buf[:n])
}

// browserID maps a browser's executable path to the app's browser ids.
func browserID(path string) string {
	p := strings.ToLower(path)
	switch strings.ToLower(filepath.Base(path)) {
	case "msedge.exe":
		return "edge"
	case "brave.exe":
		return "brave"
	case "vivaldi.exe":
		return "vivaldi"
	case "chrome.exe":
		if strings.Contains(p, `\chromium\`) {
			return "chromium"
		}
		return "chrome"
	}
	return ""
}
