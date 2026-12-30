package nexadapter

import "context"

// StreamConfig configures a streaming helper that packages may reuse inside
// namespaced communication methods.
type StreamConfig struct {
	// OnStreamStart is called when a new streaming delivery begins.
	// The adapter should create a platform message and prepare for token accumulation.
	OnStreamStart func(ctx context.Context, event StreamEvent) error

	// OnToken is called for each token in the stream.
	// The adapter should buffer tokens and periodically update the platform message
	// (e.g., Discord edits every ~300ms, Telegram editMessageText).
	OnToken func(ctx context.Context, event StreamEvent) error

	// OnToolStatus is called when a tool execution status changes.
	// The adapter can optionally display tool activity indicators.
	OnToolStatus func(ctx context.Context, event StreamEvent) error

	// OnReasoning is called for reasoning/thinking tokens.
	// The adapter can optionally display these (e.g., in a spoiler block).
	OnReasoning func(ctx context.Context, event StreamEvent) error

	// OnStreamEnd is called when the streaming delivery is complete.
	// The adapter should finalize the message and report delivery status.
	OnStreamEnd func(ctx context.Context, event StreamEvent) error

	// OnStreamError is called when an error occurs during streaming.
	// The adapter should handle partial delivery gracefully.
	OnStreamError func(ctx context.Context, event StreamEvent) error
}

// EmitStreamStatus writes an AdapterStreamStatus to stdout. Call this from
// stream callbacks to report progress to NEX.
func EmitStreamStatus(status AdapterStreamStatus) error {
	return writeJSON(status)
}
