package nexadapter

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestPollBackfillCursor(t *testing.T) {
	start := time.Unix(1, 0)
	later := start.Add(time.Second)
	for _, tc := range []struct {
		name string
		next []time.Time
		want int
	}{
		{"no progress", []time.Time{{}}, 1},
		{"same instant", []time.Time{start.UTC()}, 1},
		{"cycle", []time.Time{later, start}, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			run := PollBackfill(PollBackfillConfig[int]{
				Fetch: func(context.Context, time.Time, time.Time) ([]int, time.Time, bool, error) {
					calls++
					if calls > len(tc.next) {
						t.Fatal("retried a cursor")
					}
					return nil, tc.next[calls-1], false, nil
				},
			})
			err := run(context.Background(), "test", start, func(any) {})
			if err == nil || !strings.Contains(err.Error(), "cursor") || calls != tc.want {
				t.Fatalf("calls=%d err=%v", calls, err)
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
