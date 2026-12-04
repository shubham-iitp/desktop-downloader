package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"time"
)

// AppInfo is what the app writes to bridge\app.json on every launch.
type AppInfo struct {
	// Exe is the program to start (the installed exe, or the portable exe).
	Exe string `json:"exe"`
	// Args come before --hidden (a development run passes the app's folder to electron.exe).
	Args []string `json:"args,omitempty"`
	// Env is added to the app's environment (development runs only).
	Env map[string]string `json:"env,omitempty"`
	// Version is the app's version, which is also the version of the extension it ships.
	Version string `json:"version"`
	// Pipe is the app's named pipe.
	Pipe string `json:"pipe"`
	// UpdatingSince is set (ms) while Restart now installs an update: wait, don't start the app.
	UpdatingSince int64 `json:"updatingSince,omitempty"`
}

// Bridge handles one message. Dial, Launch and Now are swapped out in tests.
type Bridge struct {
	DataDir string
	// Browser that started the helper ("chrome", "msedge", "brave", "vivaldi", "chromium"), or "".
	Browser string
	Dial    func(pipe string) (io.ReadWriteCloser, error)
	Launch  func(app AppInfo) error
	Now     func() time.Time
	// Wait overrides launchWait (tests).
	Wait time.Duration
}

func (b *Bridge) bridgeDir() string { return filepath.Join(b.DataDir, "bridge") }

func (b *Bridge) wait() time.Duration {
	if b.Wait > 0 {
		return b.Wait
	}
	return launchWait
}

// Handle answers one message from the extension.
func (b *Bridge) Handle(msg map[string]any) map[string]any {
	id := msg["id"]
	typ, _ := msg["type"].(string)
	if v, _ := msg["v"].(float64); v != 1 {
		return errorReply(id, "BAD_VERSION", "This extension speaks a different protocol version. Reload the extension.")
	}
	switch typ {
	case "getSettings":
		s := readSettings(b.DataDir)
		return b.settingsReply(id, s)
	case "setEnabled":
		on, ok := msg["enabled"].(bool)
		if !ok {
			return errorReply(id, "BAD_MESSAGE", "enabled must be true or false")
		}
		s := readSettings(b.DataDir)
		s["enabled"] = on
		s["changedAt"] = b.Now().UnixMilli()
		if err := writeSettings(b.DataDir, s); err != nil {
			return errorReply(id, "WRITE_FAILED", "Couldn't save the setting.")
		}
		// The app's switch updates at once if it's running; otherwise it reads the file on start.
		_, _ = b.forward(map[string]any{"v": 1, "id": id, "type": "settingsChanged"}, false)
		return b.settingsReply(id, s)
	case "setSettings":
		// The extension's switches: enabled, captureDownloads (V5.1). File types are set in the app.
		patch, ok := msg["patch"].(map[string]any)
		if !ok || len(patch) == 0 {
			return errorReply(id, "BAD_MESSAGE", "patch must be an object")
		}
		s := readSettings(b.DataDir)
		for k, v := range patch {
			on, isBool := v.(bool)
			if (k != "enabled" && k != "captureDownloads") || !isBool {
				return errorReply(id, "BAD_MESSAGE", "Only enabled and captureDownloads can be set here.")
			}
			s[k] = on
		}
		s["changedAt"] = b.Now().UnixMilli()
		if err := writeSettings(b.DataDir, s); err != nil {
			return errorReply(id, "WRITE_FAILED", "Couldn't save the setting.")
		}
		_, _ = b.forward(map[string]any{"v": 1, "id": id, "type": "settingsChanged"}, false)
		return b.settingsReply(id, s)
	case "hello":
		ver, _ := msg["extVersion"].(string)
		b.recordBrowser(ver)
		app, _ := readApp(b.DataDir)
		_, err := b.forward(msg, false)
		r := b.settingsReply(id, readSettings(b.DataDir))
		r["appVersion"] = app.Version
		r["appRunning"] = err == nil
		r["browser"] = b.Browser
		return r
	case "":
		return errorReply(id, "BAD_MESSAGE", "Missing message type.")
	default:
		reply, err := b.forward(msg, true)
		if err != nil {
			var ne *noAnswer
			if errors.As(err, &ne) {
				return errorReply(id, ne.code, ne.message)
			}
			return errorReply(id, "NO_ANSWER", "Couldn't open Downloader.")
		}
		return reply
	}
}

func (b *Bridge) settingsReply(id any, s map[string]any) map[string]any {
	r := map[string]any{"v": 1, "id": id, "ok": true}
	for k, v := range s {
		r[k] = v
	}
	return r
}

type noAnswer struct{ code, message string }

func (e *noAnswer) Error() string { return e.message }

// forward sends msg to the app over its pipe and returns the app's reply. With launch, a closed
// app is started in the background and the message waits for it (up to about 20 s).
func (b *Bridge) forward(msg map[string]any, launch bool) (map[string]any, error) {
	app, err := readApp(b.DataDir)
	if err != nil || app.Pipe == "" {
		return nil, &noAnswer{"NOT_INSTALLED", "Downloader isn't set up on this computer."}
	}
	secret, err := os.ReadFile(filepath.Join(b.bridgeDir(), "secret"))
	if err != nil {
		return nil, &noAnswer{"NOT_INSTALLED", "Downloader isn't set up on this computer."}
	}
	if b.Browser != "" {
		msg["browser"] = b.Browser
	}
	req, err := json.Marshal(map[string]any{"secret": string(secret), "msg": msg})
	if err != nil {
		return nil, err
	}
	conn, err := b.Dial(app.Pipe)
	if err != nil && launch {
		conn, err = b.startAndDial(app)
	}
	if err != nil {
		return nil, &noAnswer{"NO_ANSWER", "Couldn't open Downloader."}
	}
	return exchange(conn, req, b.wait()+5*time.Second)
}

// startAndDial starts the app (unless an update is being installed) and retries the pipe until
// the app answers or the wait runs out.
func (b *Bridge) startAndDial(app AppInfo) (io.ReadWriteCloser, error) {
	updating := app.UpdatingSince > 0 && b.Now().Sub(time.UnixMilli(app.UpdatingSince)) < 2*time.Minute
	if !updating {
		if err := b.Launch(app); err != nil {
			return nil, err
		}
	}
	end := time.Now().Add(b.wait())
	for time.Now().Before(end) {
		time.Sleep(250 * time.Millisecond)
		if conn, err := b.Dial(app.Pipe); err == nil {
			return conn, nil
		}
		// The updated app writes a new app.json when it's back: start it if the update finished
		// without a relaunch.
		if updating {
			if a, err := readApp(b.DataDir); err == nil && a.UpdatingSince == 0 {
				updating = false
				app = a
				_ = b.Launch(app)
			}
		}
	}
	return nil, errors.New("no answer")
}

// exchange writes one line of JSON and reads one line back.
func exchange(conn io.ReadWriteCloser, req []byte, timeout time.Duration) (map[string]any, error) {
	type result struct {
		m   map[string]any
		err error
	}
	done := make(chan result, 1)
	go func() {
		if _, err := conn.Write(append(req, '\n')); err != nil {
			done <- result{nil, err}
			return
		}
		line, err := bufio.NewReaderSize(conn, 64<<10).ReadBytes('\n')
		if err != nil && len(line) == 0 {
			done <- result{nil, err}
			return
		}
		m, err := decode(line)
		done <- result{m, err}
	}()
	select {
	case r := <-done:
		conn.Close()
		return r.m, r.err
	case <-time.After(timeout):
		conn.Close()
		return nil, errors.New("timed out")
	}
}

func readApp(dataDir string) (AppInfo, error) {
	var a AppInfo
	raw, err := os.ReadFile(filepath.Join(dataDir, "bridge", "app.json"))
	if err != nil {
		return a, err
	}
	err = json.Unmarshal(raw, &a)
	return a, err
}

// readSettings reads extension.json. Missing or unreadable means the defaults (on).
func readSettings(dataDir string) map[string]any {
	s := map[string]any{}
	if raw, err := os.ReadFile(filepath.Join(dataDir, "extension.json")); err == nil {
		_ = json.Unmarshal(raw, &s)
	}
	if s == nil {
		s = map[string]any{}
	}
	if _, ok := s["enabled"].(bool); !ok {
		s["enabled"] = true
	}
	if _, ok := s["changedAt"].(float64); !ok {
		s["changedAt"] = float64(0)
	}
	return s
}

// writeSettings replaces extension.json atomically, keeping fields this helper doesn't know.
func writeSettings(dataDir string, s map[string]any) error {
	return writeJSONAtomic(filepath.Join(dataDir, "extension.json"), s)
}

// recordBrowser notes that this browser's extension said hello, and its version, so the app's
// Settings can show it as Connected even if the app wasn't running at the time.
func (b *Bridge) recordBrowser(version string) {
	if b.Browser == "" {
		return
	}
	file := filepath.Join(b.bridgeDir(), "browsers.json")
	seen := map[string]any{}
	if raw, err := os.ReadFile(file); err == nil {
		_ = json.Unmarshal(raw, &seen)
	}
	if seen == nil {
		seen = map[string]any{}
	}
	seen[b.Browser] = map[string]any{"version": version, "at": b.Now().UnixMilli()}
	_ = writeJSONAtomic(file, seen)
}

func writeJSONAtomic(file string, v any) error {
	raw, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp := file + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, file)
}
