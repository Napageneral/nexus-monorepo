package nexadapter

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"reflect"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

func parseJSONLLines(t *testing.T, raw string) []map[string]any {
	t.Helper()
	lines := strings.Split(strings.TrimSpace(raw), "\n")
	out := make([]map[string]any, 0, len(lines))
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		var v map[string]any
		if err := json.Unmarshal([]byte(trimmed), &v); err != nil {
			t.Fatalf("parse jsonl line: %v", err)
		}
		out = append(out, v)
	}
	return out
}

func TestServeSessionServe_InvokeRequest(t *testing.T) {
	input := strings.NewReader(`{"type":"invoke.request","request_id":"req-1","endpoint_id":"device-host-1","command":"camera.snap","payload":{"quality":"high"}}` + "\n")
	var out bytes.Buffer
	session := NewServeSession(input, &out)

	err := session.Serve(context.Background(), ServeHandlers{
		OnInvoke: func(_ context.Context, frame AdapterServeInvokeRequestFrame) (*AdapterServeInvokeResultFrame, error) {
			if frame.Command != "camera.snap" {
				t.Fatalf("unexpected command: %s", frame.Command)
			}
			return &AdapterServeInvokeResultFrame{
				OK:      true,
				Payload: map[string]any{"image": "ok"},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("Serve returned error: %v", err)
	}

	lines := parseJSONLLines(t, out.String())
	if len(lines) != 1 {
		t.Fatalf("expected 1 output frame, got %d", len(lines))
	}
	frame := lines[0]
	if frame["type"] != "invoke.result" {
		t.Fatalf("unexpected frame type: %v", frame["type"])
	}
	if frame["request_id"] != "req-1" {
		t.Fatalf("unexpected request_id: %v", frame["request_id"])
	}
	if frame["ok"] != true {
		t.Fatalf("expected ok=true, got %v", frame["ok"])
	}
}

const twoInvokeRequests = `{"type":"invoke.request","request_id":"req-1"}
{"type":"invoke.request","request_id":"req-2"}
`

func TestServeSessionServe_ReplyWriteFailureStopsDispatch(t *testing.T) {
	for _, tc := range []struct {
		name  string
		reply *AdapterServeInvokeResultFrame
		err   error
	}{
		{name: "handler error", err: errors.New("invoke failed")},
		{name: "success", reply: &AdapterServeInvokeResultFrame{OK: true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reader, writer := io.Pipe()
			reader.Close()
			defer writer.Close()
			session := NewServeSession(strings.NewReader(twoInvokeRequests), writer)
			err := session.Serve(context.Background(), ServeHandlers{
				OnInvoke: func(_ context.Context, frame AdapterServeInvokeRequestFrame) (*AdapterServeInvokeResultFrame, error) {
					if frame.RequestID != "req-1" {
						t.Fatalf("dispatched %q after failed write", frame.RequestID)
					}
					return tc.reply, tc.err
				},
			})
			if !errors.Is(err, io.ErrClosedPipe) {
				t.Fatalf("Serve returned %v, want closed pipe error", err)
			}
		})
	}
}

func TestServeSessionServe_ContinuesAfterHandlerErrorOrNilReply(t *testing.T) {
	success := map[string]any{"type": "invoke.result", "request_id": "req-2", "ok": true}
	for _, tc := range []struct {
		name     string
		firstErr error
		want     []map[string]any
	}{
		{
			name:     "handler error",
			firstErr: errors.New("invoke failed"),
			want: []map[string]any{
				{"type": "invoke.result", "request_id": "req-1", "ok": false, "error": map[string]any{"message": "invoke failed"}},
				success,
			},
		},
		{name: "nil reply", want: []map[string]any{success}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var out bytes.Buffer
			session := NewServeSession(strings.NewReader(twoInvokeRequests), &out)
			err := session.Serve(context.Background(), ServeHandlers{
				OnInvoke: func(_ context.Context, frame AdapterServeInvokeRequestFrame) (*AdapterServeInvokeResultFrame, error) {
					if frame.RequestID == "req-1" {
						return nil, tc.firstErr
					}
					return &AdapterServeInvokeResultFrame{OK: true}, nil
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			if got := parseJSONLLines(t, out.String()); !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("got replies %v, want %v", got, tc.want)
			}
		})
	}
}

func TestServeEndpointRegistry_UpsertRemove(t *testing.T) {
	var out bytes.Buffer
	session := NewServeSession(strings.NewReader(""), &out)
	registry := NewServeEndpointRegistry(session)

	if err := registry.Upsert(AdapterServeEndpoint{
		EndpointID:  "device-host-1",
		DisplayName: "Device Host",
		Platform:    "ios",
		Caps:        []string{"camera"},
		Commands:    []string{"camera.snap"},
	}); err != nil {
		t.Fatalf("Upsert failed: %v", err)
	}
	if err := registry.Remove("device-host-1"); err != nil {
		t.Fatalf("Remove failed: %v", err)
	}

	lines := parseJSONLLines(t, out.String())
	if len(lines) != 2 {
		t.Fatalf("expected 2 output frames, got %d", len(lines))
	}
	if lines[0]["type"] != "endpoint.upsert" {
		t.Fatalf("expected endpoint.upsert, got %v", lines[0]["type"])
	}
	if lines[1]["type"] != "endpoint.remove" {
		t.Fatalf("expected endpoint.remove, got %v", lines[1]["type"])
	}

	if _, ok := registry.Get("device-host-1"); ok {
		t.Fatalf("expected endpoint to be removed from registry")
	}
}

func TestServeSessionSignalWithOpenStdin(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires POSIX signals")
	}
	if os.Getenv("TEST_SERVE_CHILD") == "1" {
		ctx := signalContext()
		session := NewServeSession(os.Stdin, os.Stdout)
		if err := session.Serve(ctx, ServeHandlers{
			OnInvoke: func(context.Context, AdapterServeInvokeRequestFrame) (*AdapterServeInvokeResultFrame, error) {
				return &AdapterServeInvokeResultFrame{OK: true}, nil
			},
		}); err != nil {
			t.Fatal(err)
		}
		return
	}
	for _, sig := range []os.Signal{syscall.SIGTERM, os.Interrupt} {
		t.Run(sig.String(), func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestServeSessionSignalWithOpenStdin$")
			cmd.Env = append(os.Environ(), "TEST_SERVE_CHILD=1")
			cmd.Stderr = os.Stderr
			in, err := cmd.StdinPipe()
			if err != nil {
				t.Fatal(err)
			}
			defer in.Close()
			out, err := cmd.StdoutPipe()
			if err != nil {
				t.Fatal(err)
			}
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			defer cmd.Process.Kill()
			if _, err := in.Write([]byte("{\"type\":\"invoke.request\",\"request_id\":\"ready\"}\n")); err != nil {
				t.Fatal(err)
			}
			if line, err := bufio.NewReader(out).ReadString('\n'); err != nil || !strings.Contains(line, "ready") {
				t.Fatalf("expected reply before shutdown, got %q (%v)", line, err)
			}
			if err := cmd.Process.Signal(sig); err != nil {
				t.Fatal(err)
			}
			if err := cmd.Wait(); err != nil {
				t.Fatalf("shutdown with stdin open: %v", err)
			}
		})
	}
}
