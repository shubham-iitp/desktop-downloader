package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// fakeApp answers one pipe connection the way the app does: checks the secret, echoes the type.
func fakeApp(t *testing.T, secret string, got chan<- map[string]any) func(string) (io.ReadWriteCloser, error) {
	return func(string) (io.ReadWriteCloser, error) {
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			line, err := bufio.NewReader(server).ReadBytes('\n')
			if err != nil {
				return
			}
			var req struct {
				Secret string         `json:"secret"`
				Msg    map[string]any `json:"msg"`
			}
			_ = json.Unmarshal(line, &req)
			if got != nil {
				got <- req.Msg
			}
			reply := map[string]any{"v": 1, "id": req.Msg["id"], "ok": req.Secret == secret, "status": "accepted"}
			raw, _ := json.Marshal(reply)
			_, _ = server.Write(append(raw, '\n'))
		}()
		return client, nil
	}
}

func setup(t *testing.T) (string, *Bridge) {
	t.Helper()
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "bridge"), 0o700); err != nil {
		t.Fatal(err)
	}
	write := func(name, body string) {
		if err := os.WriteFile(filepath.Join(dir, "bridge", name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("secret", "s3cret")
	write("app.json", `{"exe":"C:\\app.exe","version":"0.5.0","pipe":"\\\\.\\pipe\\test"}`)
	now := time.UnixMilli(1_764_582_000_123)
	b := &Bridge{
		DataDir: dir,
		Browser: "brave",
		Dial:    func(string) (io.ReadWriteCloser, error) { return nil, errors.New("not running") },
		Launch:  func(AppInfo) error { return nil },
		Now:     func() time.Time { return now },
		Wait:    300 * time.Millisecond,
	}
	return dir, b
}

func TestFrameRoundTrip(t *testing.T) {
	var buf bytes.Buffer
	if err := writeMessage(&buf, map[string]any{"type": "hello", "n": 1}); err != nil {
		t.Fatal(err)
	}
	if got := buf.Bytes()[:4]; got[0] == 0 || got[3] != 0 {
		t.Fatalf("length prefix should be little-endian, got % x", got)
	}
	m, err := readMessage(&buf)
	if err != nil || m["type"] != "hello" {
		t.Fatalf("got %v, %v", m, err)
	}
}

func TestFrameRejectsBadLength(t *testing.T) {
	if _, err := readMessage(bytes.NewReader([]byte{0, 0, 0, 0})); err == nil {
		t.Fatal("zero length accepted")
	}
	if _, err := readMessage(bytes.NewReader([]byte{0xff, 0xff, 0xff, 0x7f})); err == nil {
		t.Fatal("huge length accepted")
	}
}

func TestSettingsWithoutApp(t *testing.T) {
	dir, b := setup(t)
	r := b.Handle(map[string]any{"v": 1.0, "id": "1", "type": "getSettings"})
	if r["ok"] != true || r["enabled"] != true {
		t.Fatalf("default settings: %v", r)
	}
	r = b.Handle(map[string]any{"v": 1.0, "id": "2", "type": "setEnabled", "enabled": false})
	if r["enabled"] != false || r["changedAt"] != int64(1_764_582_000_123) {
		t.Fatalf("setEnabled reply: %v", r)
	}
	raw, _ := os.ReadFile(filepath.Join(dir, "extension.json"))
	var s map[string]any
	_ = json.Unmarshal(raw, &s)
	if s["enabled"] != false {
		t.Fatalf("file: %s", raw)
	}
}

func TestSetEnabledKeepsOtherFields(t *testing.T) {
	dir, b := setup(t)
	_ = os.WriteFile(filepath.Join(dir, "extension.json"), []byte(`{"enabled":true,"changedAt":5,"captureTypes":["mp4"]}`), 0o600)
	b.Handle(map[string]any{"v": 1.0, "id": "1", "type": "setEnabled", "enabled": false})
	raw, _ := os.ReadFile(filepath.Join(dir, "extension.json"))
	if !bytes.Contains(raw, []byte(`"captureTypes"`)) {
		t.Fatalf("lost a field: %s", raw)
	}
}

func TestSetSettingsCaptureSwitch(t *testing.T) {
	dir, b := setup(t)
	_ = os.WriteFile(filepath.Join(dir, "extension.json"), []byte(`{"enabled":true,"changedAt":5,"captureTypes":["mp4"]}`), 0o600)
	r := b.Handle(map[string]any{"v": 1.0, "id": "1", "type": "setSettings", "patch": map[string]any{"captureDownloads": false}})
	if r["ok"] != true || r["captureDownloads"] != false || r["enabled"] != true {
		t.Fatalf("setSettings reply: %v", r)
	}
	raw, _ := os.ReadFile(filepath.Join(dir, "extension.json"))
	if !bytes.Contains(raw, []byte(`"captureTypes"`)) || !bytes.Contains(raw, []byte(`"captureDownloads": false`)) {
		t.Fatalf("file: %s", raw)
	}
	// The type list is the app's to change; other keys are refused.
	r = b.Handle(map[string]any{"v": 1.0, "id": "2", "type": "setSettings", "patch": map[string]any{"captureTypes": []any{"exe"}}})
	if r["ok"] != false {
		t.Fatalf("captureTypes accepted: %v", r)
	}
}

func TestHelloRecordsBrowser(t *testing.T) {
	dir, b := setup(t)
	r := b.Handle(map[string]any{"v": 1.0, "id": "h", "type": "hello", "extVersion": "0.5.0"})
	if r["appVersion"] != "0.5.0" || r["appRunning"] != false || r["browser"] != "brave" {
		t.Fatalf("hello reply: %v", r)
	}
	raw, _ := os.ReadFile(filepath.Join(dir, "bridge", "browsers.json"))
	if !bytes.Contains(raw, []byte(`"brave"`)) || !bytes.Contains(raw, []byte(`"0.5.0"`)) {
		t.Fatalf("browsers.json: %s", raw)
	}
}

func TestHelloNeverStartsTheApp(t *testing.T) {
	_, b := setup(t)
	var launched atomic.Int32
	b.Launch = func(AppInfo) error { launched.Add(1); return nil }
	b.Handle(map[string]any{"v": 1.0, "id": "h", "type": "hello"})
	b.Handle(map[string]any{"v": 1.0, "id": "s", "type": "getSettings"})
	if launched.Load() != 0 {
		t.Fatal("hello or getSettings started the app")
	}
}

func TestForwardToRunningApp(t *testing.T) {
	_, b := setup(t)
	got := make(chan map[string]any, 1)
	b.Dial = fakeApp(t, "s3cret", got)
	r := b.Handle(map[string]any{"v": 1.0, "id": "c1", "type": "capture"})
	if r["ok"] != true || r["status"] != "accepted" || r["id"] != "c1" {
		t.Fatalf("reply: %v", r)
	}
	if m := <-got; m["browser"] != "brave" {
		t.Fatalf("browser not added: %v", m)
	}
}

func TestStartsAppWhenClosed(t *testing.T) {
	_, b := setup(t)
	var launched atomic.Int32
	app := fakeApp(t, "s3cret", nil)
	b.Launch = func(a AppInfo) error {
		if a.Exe != `C:\app.exe` {
			t.Errorf("launched %q", a.Exe)
		}
		launched.Add(1)
		return nil
	}
	b.Dial = func(p string) (io.ReadWriteCloser, error) {
		if launched.Load() == 0 {
			return nil, errors.New("not running")
		}
		return app(p)
	}
	r := b.Handle(map[string]any{"v": 1.0, "id": "c2", "type": "capture"})
	if launched.Load() != 1 || r["ok"] != true {
		t.Fatalf("launched %d, reply %v", launched.Load(), r)
	}
}

func TestNoAnswerAfterWait(t *testing.T) {
	_, b := setup(t)
	r := b.Handle(map[string]any{"v": 1.0, "id": "c3", "type": "capture"})
	e, _ := r["error"].(map[string]any)
	if r["ok"] != false || e["code"] != "NO_ANSWER" {
		t.Fatalf("reply: %v", r)
	}
}

func TestWaitsDuringUpdate(t *testing.T) {
	dir, b := setup(t)
	_ = os.WriteFile(filepath.Join(dir, "bridge", "app.json"), []byte(`{"exe":"C:\\app.exe","version":"0.5.0","pipe":"p","updatingSince":1764582000000}`), 0o600)
	var launched atomic.Int32
	b.Launch = func(AppInfo) error { launched.Add(1); return nil }
	b.Handle(map[string]any{"v": 1.0, "id": "c4", "type": "capture"})
	if launched.Load() != 0 {
		t.Fatal("started the app while an update was installing")
	}
}

func TestNotInstalled(t *testing.T) {
	dir, b := setup(t)
	_ = os.Remove(filepath.Join(dir, "bridge", "app.json"))
	r := b.Handle(map[string]any{"v": 1.0, "id": "c5", "type": "capture"})
	if e, _ := r["error"].(map[string]any); e["code"] != "NOT_INSTALLED" {
		t.Fatalf("reply: %v", r)
	}
}

func TestBadVersion(t *testing.T) {
	_, b := setup(t)
	r := b.Handle(map[string]any{"v": 2.0, "id": "x", "type": "hello"})
	if e, _ := r["error"].(map[string]any); e["code"] != "BAD_VERSION" {
		t.Fatalf("reply: %v", r)
	}
}

func TestBrowserID(t *testing.T) {
	cases := map[string]string{
		`C:\Program Files\Google\Chrome\Application\chrome.exe`:              "chrome",
		`C:\Users\x\AppData\Local\Chromium\Application\chrome.exe`:           "chromium",
		`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`:       "edge",
		`C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe`: "brave",
		`C:\Users\x\AppData\Local\Vivaldi\Application\vivaldi.exe`:           "vivaldi",
		`C:\Windows\System32\cmd.exe`:                                        "",
	}
	for p, want := range cases {
		if got := browserID(p); got != want {
			t.Errorf("%s: got %q, want %q", p, got, want)
		}
	}
}
