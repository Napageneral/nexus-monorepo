package nexadapter

import (
	"context"
	"errors"
	"math"
	"testing"
	"time"
)

func TestSleepContextCanceledWithoutDelay(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := SleepContext(ctx, 0); !errors.Is(err, context.Canceled) {
		t.Fatalf("SleepContext error = %v, want context.Canceled", err)
	}
}

func TestWithRetryStopsBeforeFirstAttempt(t *testing.T) {
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	expired, stop := context.WithDeadline(context.Background(), time.Unix(0, 0))
	defer stop()

	for _, tc := range []struct {
		name string
		ctx  context.Context
		want error
	}{
		{"canceled", canceled, context.Canceled},
		{"expired", expired, context.DeadlineExceeded},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var attempts, predicates, notifications int
			_, err := WithRetry(tc.ctx, func() (string, error) {
				attempts++
				return "unexpected success", nil
			}, RetryOptions{
				ShouldRetry: func(error, int) bool {
					predicates++
					return true
				},
				OnRetry: func(error, int, time.Duration) { notifications++ },
			})
			if !errors.Is(err, tc.want) {
				t.Errorf("WithRetry error = %v, want %v", err, tc.want)
			}
			if attempts != 0 || predicates != 0 || notifications != 0 {
				t.Errorf("attempts = %d, predicates = %d, notifications = %d, want all zero", attempts, predicates, notifications)
			}
		})
	}
}

func TestWithRetryStopsAfterCancellation(t *testing.T) {
	for _, tc := range []struct {
		name           string
		cancelInWork   bool
		retry          bool
		wantPredicates int
	}{
		{"failed attempt", true, true, 0},
		{"predicate allows retry", false, true, 1},
		{"predicate declines retry", false, false, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			var attempts, predicates, notifications int
			_, err := WithRetry(ctx, func() (int, error) {
				attempts++
				if tc.cancelInWork {
					cancel()
				}
				return 0, errors.New("failed")
			}, RetryOptions{
				ShouldRetry: func(error, int) bool {
					predicates++
					cancel()
					return tc.retry
				},
				OnRetry: func(error, int, time.Duration) { notifications++ },
			})
			if !errors.Is(err, context.Canceled) {
				t.Errorf("WithRetry error = %v, want context.Canceled", err)
			}
			if attempts != 1 || predicates != tc.wantPredicates || notifications != 0 {
				t.Errorf("attempts = %d, predicates = %d, notifications = %d, want 1, %d, 0", attempts, predicates, notifications, tc.wantPredicates)
			}
		})
	}
}

func TestWithRetryPreservesSuccessDuringCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	value, err := WithRetry(ctx, func() (string, error) {
		cancel()
		return "done", nil
	}, RetryOptions{})
	if err != nil || value != "done" {
		t.Fatalf("WithRetry = (%q, %v), want (done, nil)", value, err)
	}
}

func TestWithRetryEventuallySucceeds(t *testing.T) {
	attempts := 0
	value, err := WithRetry(context.Background(), func() (string, error) {
		attempts++
		if attempts < 3 {
			return "", errors.New("retry me")
		}
		return "ok", nil
	}, RetryOptions{
		Attempts:     3,
		InitialDelay: time.Millisecond,
		MaxDelay:     time.Millisecond,
	})
	if err != nil {
		t.Fatalf("WithRetry: %v", err)
	}
	if value != "ok" {
		t.Fatalf("value = %q", value)
	}
	if attempts != 3 {
		t.Fatalf("attempts = %d", attempts)
	}
}

func TestParseRetryAfterMs(t *testing.T) {
	if got := ParseRetryAfterMs("2"); got != 2000 {
		t.Fatalf("seconds parse = %d", got)
	}
	if got := ParseRetryAfterMs(1500); got != 1500 {
		t.Fatalf("int parse = %d", got)
	}
}

func TestParseRetryAfterMsBounds(t *testing.T) {
	limit := int(min(int64(math.MaxInt), math.MaxInt64/int64(time.Millisecond)))
	for _, v := range []any{math.MaxInt, int64(math.MaxInt64), math.MaxFloat64, "1e308", "1e500", "9223372036854776", "9999-12-31T23:59:59Z"} {
		if got := ParseRetryAfterMs(v); got != limit {
			t.Errorf("ParseRetryAfterMs(%v) = %d, want %d", v, got, limit)
		}
	}
	for _, v := range []any{-1, math.NaN(), math.Inf(1), "Inf", "-1e500", "-2", "bad"} {
		if got := ParseRetryAfterMs(v); got != 0 {
			t.Errorf("ParseRetryAfterMs(%v) = %d, want zero", v, got)
		}
	}
	if got := ParseRetryAfterMs(" 1.25 "); got != 1250 {
		t.Errorf("fractional seconds = %d", got)
	}
}

func TestWithRetryBoundsDelays(t *testing.T) {
	const capDelay = 3 * time.Millisecond
	for _, tc := range []struct {
		initial time.Duration
		factor  float64
		first   time.Duration
		second  time.Duration
	}{
		{time.Hour, 2, capDelay, capDelay},
		{time.Millisecond, math.MaxFloat64, time.Millisecond, capDelay},
		{time.Millisecond, math.NaN(), time.Millisecond, 2 * time.Millisecond},
		{time.Millisecond, math.Inf(1), time.Millisecond, 2 * time.Millisecond},
	} {
		ctx, cancel := context.WithCancel(context.Background())
		var delays []time.Duration
		_, err := WithRetry(ctx, func() (int, error) {
			return 0, errors.New("retry")
		}, RetryOptions{
			InitialDelay: tc.initial, MaxDelay: capDelay, Factor: tc.factor,
			OnRetry: func(_ error, attempt int, delay time.Duration) {
				delays = append(delays, delay)
				if attempt == 2 || delay > capDelay {
					cancel()
				}
			},
		})
		cancel()
		if !errors.Is(err, context.Canceled) || len(delays) != 2 || delays[0] != tc.first || delays[1] != tc.second {
			t.Errorf("initial %s factor %v: delays %v, err %v", tc.initial, tc.factor, delays, err)
		}
	}
}
