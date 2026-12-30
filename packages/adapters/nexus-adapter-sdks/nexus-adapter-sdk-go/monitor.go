package nexadapter

import (
	"cmp"
	"context"
	"fmt"
	"time"
)

// EmitFunc is called by monitor/backfill handlers to emit adapter-facing JSON
// records to stdout. The CLI emitter is thread-safe and returns only after
// a successful JSONL write. Serialization or write failure exits the process.
type EmitFunc func(record any)

// PollConfig configures a polling-based monitor.
//
// Use PollMonitor when your adapter reads from a database, API, or any
// other pull-based source. The SDK manages the polling loop, cursor
// advancement, and JSONL emission — you just write the fetch function.
type PollConfig[T any] struct {
	// Interval between polls. Required.
	Interval time.Duration

	// Fetch retrieves events since the given cursor time.
	// Returns the events and the new cursor position.
	// If newCursor is zero, the cursor is not advanced (useful when no events found).
	// The function should respect ctx cancellation.
	Fetch func(ctx context.Context, since time.Time) (records []T, newCursor time.Time, err error)

	// InitialCursor is the starting cursor position.
	// Defaults to time.Now() if zero.
	InitialCursor time.Time

	// ErrorBackoff is how long to wait after a fetch error before retrying.
	// Defaults to the poll Interval if zero.
	ErrorBackoff time.Duration

	// MaxConsecutiveErrors is how many consecutive fetch errors before the
	// monitor exits with an error. 0 means never exit (keep retrying forever).
	MaxConsecutiveErrors int
}

func emitPollBatch[T any](emit EmitFunc, records []T, cursor *time.Time, next time.Time) {
	// Emit events
	for _, record := range records {
		emit(record)
	}
	// Advance cursor
	if !next.IsZero() {
		*cursor = next
	}
}

// PollMonitor returns a MonitorFunc that polls at a fixed interval.
// It handles the sleep/poll/emit/cursor-advance cycle. The adapter author
// only provides the Fetch function.
//
// Example:
//
//	adapter := nexadapter.Adapter{
//	    Operations: nexadapter.AdapterOperations{
//	        MonitorStart: nexadapter.PollMonitor(nexadapter.PollConfig[nexadapter.AdapterInboundRecord]{
//	            Interval: 10 * time.Second,
//	            Fetch: func(ctx context.Context, since time.Time) ([]nexadapter.AdapterInboundRecord, time.Time, error) {
//	                rows := queryMessagesAfter(since)
//	                var records []nexadapter.AdapterInboundRecord
//	                var latest time.Time
//	                for _, row := range rows {
//	                    records = append(records, convertToRecord(row))
//	                    if row.Date.After(latest) {
//	                        latest = row.Date
//	                    }
//	                }
//	                return records, latest, nil
//	            },
//	        }),
//	    },
//	}
func PollMonitor[T any](config PollConfig[T]) func(ctx context.Context, connectionID string, emit EmitFunc) error {
	return func(ctx context.Context, connectionID string, emit EmitFunc) error {
		cursor := config.InitialCursor
		if cursor.IsZero() {
			cursor = time.Now()
		}

		consecutiveErrors := 0

		for ctx.Err() == nil {
			records, newCursor, err := config.Fetch(ctx, cursor)
			if err != nil {
				consecutiveErrors++
				LogError("poll fetch error (%d consecutive): %v", consecutiveErrors, err)

				if config.MaxConsecutiveErrors > 0 && consecutiveErrors >= config.MaxConsecutiveErrors {
					return fmt.Errorf("too many consecutive errors (%d): %w", consecutiveErrors, err)
				}

				// Back off on error
				select {
				case <-ctx.Done():
					return nil
				case <-time.After(cmp.Or(config.ErrorBackoff, config.Interval)):
					continue
				}
			}

			// Reset error counter on success
			consecutiveErrors = 0

			emitPollBatch(emit, records, &cursor, newCursor)
			if len(records) > 0 {
				LogDebug("emitted %d records", len(records))
			}

			// Wait for next poll
			if SleepContext(ctx, config.Interval) != nil {
				break
			}
		}
		LogInfo("monitor shutting down (context cancelled)")
		return nil
	}
}

const maxBackfillPages = 100_000

type PollBackfillConfig[T any] struct {
	InitialCursor time.Time
	Fetch         func(ctx context.Context, cursor time.Time, since time.Time) (records []T, newCursor time.Time, done bool, err error)
}

func PollBackfill[T any](config PollBackfillConfig[T]) func(ctx context.Context, connectionID string, since time.Time, emit EmitFunc) error {
	return func(ctx context.Context, connectionID string, since time.Time, emit EmitFunc) error {
		cursor := config.InitialCursor
		if cursor.IsZero() {
			cursor = since
		}

		// Compare instants independently of location and monotonic clock metadata.
		seen := map[time.Time]struct{}{cursor.UTC(): {}}
		for ctx.Err() == nil {
			// The set includes the cursor for the page about to be fetched.
			if len(seen) > maxBackfillPages {
				return fmt.Errorf("backfill page limit reached (%d) with more pages pending", maxBackfillPages)
			}
			records, newCursor, done, err := config.Fetch(ctx, cursor, since)
			if err != nil {
				return err
			}
			if !done {
				if newCursor.IsZero() {
					return fmt.Errorf("backfill cursor missing")
				}
				key := newCursor.UTC()
				if _, repeated := seen[key]; repeated {
					return fmt.Errorf("backfill cursor repeated")
				}
				seen[key] = struct{}{}
			}
			emitPollBatch(emit, records, &cursor, newCursor)
			if done {
				break
			}
		}
		return nil
	}
}
