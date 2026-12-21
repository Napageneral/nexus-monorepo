package nexadapter

import (
	"context"
	"errors"
	"math"
	"testing"
	"time"
)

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
