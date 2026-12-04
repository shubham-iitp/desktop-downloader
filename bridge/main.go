// downloader-bridge: the native-messaging helper for the Downloader browser extension (V5).
//
// The browser starts it fresh for every message (chrome.runtime.sendNativeMessage) and talks
// over stdin/stdout: a 4-byte little-endian length, then UTF-8 JSON. The helper answers the
// settings messages itself from extension.json, so checking the on/off switch never starts the
// app, and passes everything else to the running app over its named pipe, starting the app in
// the background first if nothing answers.
//
// The app copies this program to <app data>\bridge\ and registers it there, so the data folder
// is always the parent of the folder this program runs from.
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"
)

// maxIn caps a message from the browser. The extension's messages are a few KB at most.
const maxIn = 8 << 20

// version is set at build time (-X main.version=...) to the app's version.
var version = "dev"

// launchWait is how long a message waits for the app to start and answer (tech doc: ~20 s).
const launchWait = 20 * time.Second

func main() {
	exe, err := os.Executable()
	if err != nil {
		os.Exit(1)
	}
	exe, _ = filepath.EvalSymlinks(exe)
	b := &Bridge{
		DataDir: filepath.Dir(filepath.Dir(exe)),
		Browser: detectBrowser(),
		Dial:    dialPipe,
		Launch:  launchApp,
		Now:     time.Now,
	}
	if err := serve(os.Stdin, os.Stdout, b); err != nil {
		fmt.Fprintln(os.Stderr, "downloader-bridge:", err)
		os.Exit(1)
	}
}

// serve reads one message, handles it and writes the reply. The browser starts a new process
// for each sendNativeMessage call, so one message per run is all there is.
func serve(in io.Reader, out io.Writer, b *Bridge) error {
	msg, err := readMessage(in)
	if err != nil {
		return err
	}
	return writeMessage(out, b.Handle(msg))
}

// errorReply is the reply for a message the helper couldn't handle.
func errorReply(id any, code, message string) map[string]any {
	return map[string]any{"v": 1, "id": id, "ok": false, "error": map[string]any{"code": code, "message": message}}
}

func decode(raw []byte) (map[string]any, error) {
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, err
	}
	if m == nil {
		return nil, fmt.Errorf("not an object")
	}
	return m, nil
}
