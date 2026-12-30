package nexadapter

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestPollBackfillCursor(t *testing.T) {
	start := time.Unix(1, 0).UTC()
	later := start.Add(time.Second)
	otherZone := start.In(time.FixedZone("UTC+1", 3600))
	for _, tc := range []struct {
		name string
		next []time.Time
		done bool
		want []int
	}{
		{"no progress", []time.Time{{}}, false, nil},
		{"self loop", []time.Time{start}, false, nil},
		{"same instant", []time.Time{otherZone}, false, nil},
		{"cycle", []time.Time{later, start}, false, []int{1}},
		{"terminal with cursor", []time.Time{start}, true, []int{1}},
		{"terminal without cursor", []time.Time{{}}, true, []int{1}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			wantCursor := start
			var emitted []int
			run := PollBackfill(PollBackfillConfig[int]{
				Fetch: func(_ context.Context, cursor, since time.Time) ([]int, time.Time, bool, error) {
					if calls >= len(tc.next) {
						t.Fatal("retried a cursor")
					}
					if !cursor.Equal(wantCursor) {
						t.Fatalf("fetch %d cursor = %v, want %v", calls+1, cursor, wantCursor)
					}
					wantCursor = tc.next[calls]
					calls++
					return []int{calls}, wantCursor, tc.done, nil
				},
			})
			err := run(context.Background(), "test", start, func(row any) {
				emitted = append(emitted, row.(int))
			})
			if calls != len(tc.next) || !slices.Equal(emitted, tc.want) {
				t.Errorf("calls=%d emitted=%v, want calls=%d emitted=%v", calls, emitted, len(tc.next), tc.want)
			}
			if tc.done && err != nil {
				t.Fatal(err)
			}
			if !tc.done && (err == nil || !strings.Contains(err.Error(), "cursor")) {
				t.Fatalf("expected cursor error, got %v", err)
			}
		})
	}
}

func TestPollBackfillPageLimit(t *testing.T) {
	for _, complete := range []bool{true, false} {
		calls, emitted := 0, 0
		run := PollBackfill(PollBackfillConfig[int]{
			Fetch: func(_ context.Context, cursor, since time.Time) ([]int, time.Time, bool, error) {
				calls++
				if calls > 100_000 {
					t.Fatal("exceeded page limit")
				}
				if complete && calls == 100_000 {
					return []int{calls}, cursor, true, nil
				}
				return []int{calls}, cursor.Add(time.Second), false, nil
			},
		})
		err := run(context.Background(), "test", time.Unix(1, 0), func(any) { emitted++ })
		if calls != 100_000 || emitted != calls || (err == nil) != complete {
			t.Fatalf("complete=%t calls=%d emitted=%d err=%v", complete, calls, emitted, err)
		}
	}
}

// Run the real CLI in a child so closing stdout and exiting cannot affect the
// test runner. The channel fails JSON encoding while stdout is still writable.
func testCLIEmitFailures(t *testing.T, args []string, operations func(any) AdapterOperations) {
	t.Helper()
	if failure := os.Getenv("TEST_ADAPTER_EMIT_FAILURE"); failure != "" {
		var record any = make(chan int)
		if failure == "write" {
			record = "valid"
			if err := os.Stdout.Close(); err != nil {
				t.Fatal(err)
			}
		}
		os.Args = append([]string{"adapter"}, args...)
		Run(Adapter{Operations: operations(record)})
		os.Exit(0)
	}

	testName := t.Name()
	for _, failure := range []string{"write", "marshal"} {
		t.Run(failure, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^"+testName+"$")
			cmd.Env = append(os.Environ(), "TEST_ADAPTER_EMIT_FAILURE="+failure)
			if args[0] == "adapter.serve.start" {
				cmd.Stdin = strings.NewReader(`{"type":"invoke.request","request_id":"test"}` + "\n")
			}
			var stderr bytes.Buffer
			cmd.Stderr = &stderr
			stdout, err := cmd.Output()
			var exit *exec.ExitError
			if !errors.As(err, &exit) || exit.ExitCode() != 1 {
				t.Fatalf("expected exit 1, got %v, stderr=%s", err, &stderr)
			}
			want := os.ErrClosed.Error()
			if failure == "marshal" {
				want = "unsupported type: chan int"
			}
			if !strings.Contains(stderr.String(), want) || strings.Contains(stderr.String(), "advanced") || len(stdout) != 0 {
				t.Fatalf("expected only a terminal %q error, stdout=%q stderr=%s", want, stdout, &stderr)
			}
		})
	}
}

func TestMonitorEmitFailure(t *testing.T) {
	testCLIEmitFailures(t, []string{"adapter.monitor.start"}, func(record any) AdapterOperations {
		start := time.Unix(1, 0)
		return AdapterOperations{MonitorStart: PollMonitor(PollConfig[any]{
			InitialCursor:        start,
			MaxConsecutiveErrors: 1,
			Fetch: func(_ context.Context, cursor time.Time) ([]any, time.Time, error) {
				if !cursor.Equal(start) {
					return nil, time.Time{}, fmt.Errorf("advanced monitor cursor to %v", cursor)
				}
				next := cursor.Add(time.Second)
				return []any{record, NewCheckpoint("monitor", "cursor", next)}, next, nil
			},
		})}
	})
}

func TestServeEmitFailure(t *testing.T) {
	testCLIEmitFailures(t, []string{"adapter.serve.start", "--connection", "test"}, func(record any) AdapterOperations {
		return AdapterOperations{ServeStart: func(ctx context.Context, _ string, session *ServeSession) error {
			return session.Serve(ctx, ServeHandlers{
				OnInvoke: func(context.Context, AdapterServeInvokeRequestFrame) (*AdapterServeInvokeResultFrame, error) {
					if record == "valid" {
						// Exercise the error reply path, which ignores the frame write result.
						return nil, errors.New("invoke failed")
					}
					return &AdapterServeInvokeResultFrame{OK: true, Payload: map[string]any{"value": record}}, nil
				},
			})
		}}
	})
}
