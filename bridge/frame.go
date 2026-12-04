package main

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
)

// readMessage reads one native-messaging frame: a 4-byte length in native byte order
// (little-endian on every platform Chromium supports) and that many bytes of JSON.
func readMessage(r io.Reader) (map[string]any, error) {
	var n uint32
	if err := binary.Read(r, binary.LittleEndian, &n); err != nil {
		return nil, fmt.Errorf("reading length: %w", err)
	}
	if n == 0 || n > maxIn {
		return nil, fmt.Errorf("message length %d out of range", n)
	}
	buf := make([]byte, n)
	if _, err := io.ReadFull(r, buf); err != nil {
		return nil, fmt.Errorf("reading message: %w", err)
	}
	return decode(buf)
}

// writeMessage writes one frame. The browser accepts replies of up to 1 MB.
func writeMessage(w io.Writer, v any) error {
	buf, err := json.Marshal(v)
	if err != nil {
		return err
	}
	if len(buf) > 1<<20 {
		return fmt.Errorf("reply too large (%d bytes)", len(buf))
	}
	if err := binary.Write(w, binary.LittleEndian, uint32(len(buf))); err != nil {
		return err
	}
	_, err = w.Write(buf)
	return err
}
