package nexadapter

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
)

var ErrTargetContainerRequired = fmt.Errorf("target.channel.container_id is required")

type RetryOptions struct {
	Attempts     int
	InitialDelay time.Duration
	MaxDelay     time.Duration
	Factor       float64
	ShouldRetry  func(err error, attempt int) bool
	OnRetry      func(err error, attempt int, delay time.Duration)
}

func SleepContext(ctx context.Context, delay time.Duration) error {
	if err := ctx.Err(); err != nil || delay <= 0 {
		return err
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// ParseRetryAfterMs accepts numeric milliseconds, seconds as text, or a date.
// Bound the result before converting to int or multiplying by time.Millisecond.
func ParseRetryAfterMs(value any) int {
	const limit = min(int64(math.MaxInt), math.MaxInt64/int64(time.Millisecond))
	var ms float64
	switch v := value.(type) {
	case int:
		ms = float64(v)
	case int64:
		ms = float64(v)
	case float64:
		if math.IsInf(v, 0) {
			return 0
		}
		ms = v
	case string:
		trimmed := strings.TrimSpace(v)
		seconds, err := strconv.ParseFloat(trimmed, 64)
		if errors.Is(err, strconv.ErrRange) && math.IsInf(seconds, 1) {
			return int(limit)
		}
		if err == nil && !math.IsInf(seconds, 0) {
			ms = seconds * 1000
		} else if parsed, err := time.Parse(time.RFC1123, trimmed); err == nil {
			ms = float64(time.Until(parsed).Milliseconds())
		} else if parsed, err := time.Parse(time.RFC3339, trimmed); err == nil {
			ms = float64(time.Until(parsed).Milliseconds())
		}
	}
	if math.IsNaN(ms) || ms <= 0 {
		return 0
	}
	return int(min(ms, float64(limit)))
}

func WithRetry[T any](ctx context.Context, work func() (T, error), options RetryOptions) (T, error) {
	var zero T

	attempts := options.Attempts
	if attempts <= 0 {
		attempts = 3
	}
	delay := options.InitialDelay
	if delay <= 0 {
		delay = time.Second
	}
	maxDelay := options.MaxDelay
	if maxDelay <= 0 {
		maxDelay = 30 * time.Second
	}
	delay = min(delay, maxDelay)
	factor := options.Factor
	if factor <= 0 || math.IsNaN(factor) || math.IsInf(factor, 0) {
		factor = 2
	}

	for attempt := 1; ; attempt++ {
		if err := ctx.Err(); err != nil {
			return zero, err
		}
		result, err := work()
		if err == nil {
			return result, nil
		}
		if err := ctx.Err(); err != nil {
			return zero, err
		}

		if options.ShouldRetry != nil {
			shouldRetry := options.ShouldRetry(err, attempt)
			if err := ctx.Err(); err != nil {
				return zero, err
			}
			if !shouldRetry {
				return zero, err
			}
		}
		if attempt >= attempts {
			return zero, err
		}
		if options.OnRetry != nil {
			options.OnRetry(err, attempt, delay)
		}
		if err := SleepContext(ctx, delay); err != nil {
			return zero, err
		}

		// A large product can overflow time.Duration and skip the next sleep.
		next := float64(delay) * factor
		if next >= float64(maxDelay) {
			delay = maxDelay
		} else {
			delay = time.Duration(next)
		}
	}
}
