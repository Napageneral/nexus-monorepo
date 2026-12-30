package nexadapter

import "time"

// --- Adapter Identity & Registration ---

// AdapterInfo is returned by the `adapter.info` operation. Describes the
// adapter's identity, supported operations, and channel features to NEX.
type AdapterInfo struct {
	// Identity
	Platform string `json:"platform"` // "gmail", "imessage", "discord", etc.
	Name     string `json:"name"`     // Human-friendly name
	Version  string `json:"version"`  // Semver

	// Supported adapter operations
	Operations []AdapterOperation `json:"operations"`

	// Provider-native typed methods exposed by this adapter.
	Methods []AdapterMethod `json:"methods"`

	// Optional declaration metadata for the package-native method catalog.
	MethodCatalog *AdapterMethodCatalog `json:"methodCatalog,omitempty"`

	// Optional projection metadata describing the Nex ingest contract this
	// provider package owns.
	Projection *AdapterProjection `json:"projection,omitempty"`

	// Credential linking
	CredentialService   string `json:"credential_service,omitempty"` // Links to credential store service
	MultiAccount        bool   `json:"multi_account"`
	SupportsPayloadFile bool   `json:"supports_payload_file,omitempty"`

	// Platform capabilities (for agent context)
	PlatformCapabilities ChannelCapabilities `json:"platform_capabilities"`

	// Optional auth manifest used by runtime/control-plane credential orchestration.
	Auth *AdapterAuthManifest `json:"auth,omitempty"`
}

// AdapterMethod describes one provider-native typed method exposed by an adapter.
type AdapterMethod struct {
	Name               string                    `json:"name"`
	Description        string                    `json:"description,omitempty"`
	Action             string                    `json:"action"` // "read" | "write"
	Params             map[string]any            `json:"params,omitempty"`
	Response           map[string]any            `json:"response,omitempty"`
	ConnectionRequired bool                      `json:"connection_required"`
	MutatesRemote      bool                      `json:"mutates_remote"`
	Origin             AdapterMethodOrigin       `json:"origin"`
	ContextHints       AdapterMethodContextHints `json:"context_hints"`
}

type AdapterMethodCatalog struct {
	Source    string `json:"source,omitempty"` // "manifest" | "openapi" | "graphql"
	Document  string `json:"document,omitempty"`
	Namespace string `json:"namespace,omitempty"`
}

type AdapterProjection struct {
	Platform      string                      `json:"platform,omitempty"`
	Families      []AdapterProjectionFamily   `json:"families,omitempty"`
	Backfill      *AdapterProjectionSync      `json:"backfill,omitempty"`
	Monitor       *AdapterProjectionSync      `json:"monitor,omitempty"`
	Routing       *AdapterProjectionRouting   `json:"routing,omitempty"`
	RecordIDs     *AdapterProjectionRecordIDs `json:"record_ids,omitempty"`
	Normalization *AdapterProjectionNormalize `json:"normalization,omitempty"`
}

type AdapterProjectionFamily struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

type AdapterProjectionSync struct {
	Supported bool   `json:"supported"`
	Strategy  string `json:"strategy,omitempty"`
	Cursor    string `json:"cursor,omitempty"`
}

type AdapterProjectionRouting struct {
	Space            string `json:"space,omitempty"`
	Container        string `json:"container,omitempty"`
	Thread           string `json:"thread,omitempty"`
	ThreadsSupported bool   `json:"threads_supported,omitempty"`
}

type AdapterProjectionRecordIDs struct {
	Record    string `json:"record"`
	Container string `json:"container,omitempty"`
	Thread    string `json:"thread,omitempty"`
}

type AdapterProjectionNormalize struct {
	Content     string `json:"content,omitempty"`
	Attachments bool   `json:"attachments,omitempty"`
}

type AdapterMethodOrigin struct {
	PackageKind       string `json:"package_kind,omitempty"`
	PackageID         string `json:"package_id,omitempty"`
	PackageVersion    string `json:"package_version,omitempty"`
	DeclarationMode   string `json:"declaration_mode"`   // "manifest" | "openapi" | "builtin"
	DeclarationSource string `json:"declaration_source"` // e.g. "adapter.nexus.json"
	Namespace         string `json:"namespace"`
}

type AdapterMethodContextHintValue struct {
	Value      any    `json:"value"`
	Source     string `json:"source"`
	Confidence string `json:"confidence"` // "exact" | "derived" | "weak"
}

type AdapterMethodContextHints struct {
	Params map[string]AdapterMethodContextHintValue `json:"params"`
}

// AdapterAuthManifest describes credential setup methods exposed by an adapter.
type AdapterAuthManifest struct {
	Methods    []AdapterAuthMethod `json:"methods"`
	SetupGuide string              `json:"setupGuide,omitempty"`
}

type AdapterAuthFieldOption struct {
	Label string `json:"label"`
	Value string `json:"value"`
}

type AdapterAuthField struct {
	Name        string                   `json:"name"`
	Label       string                   `json:"label"`
	Type        string                   `json:"type"` // "secret" | "text" | "select"
	Required    bool                     `json:"required"`
	Placeholder string                   `json:"placeholder,omitempty"`
	Options     []AdapterAuthFieldOption `json:"options,omitempty"`
}

type AdapterAuthMethod struct {
	ID string `json:"id,omitempty"`

	Type string `json:"type"` // "oauth2" | "api_key" | "file_upload" | "custom_flow"

	// Shared display metadata
	Label string `json:"label"`
	Icon  string `json:"icon"`

	// oauth2/api_key
	Service string `json:"service,omitempty"`

	// oauth2
	Scopes                []string `json:"scopes,omitempty"`
	PlatformCredentials   bool     `json:"platformCredentials,omitempty"`
	PlatformCredentialURL string   `json:"platformCredentialUrl,omitempty"`

	// api_key
	Fields []AdapterAuthField `json:"fields,omitempty"`

	// file_upload
	Accept      []string `json:"accept,omitempty"`
	TemplateURL string   `json:"templateUrl,omitempty"`
	MaxSize     int      `json:"maxSize,omitempty"`
}

// AdapterOperation identifies a runtime operation the adapter supports.
type AdapterOperation string

const (
	OpAdapterInfo            AdapterOperation = "adapter.info"
	OpAdapterMonitorStart    AdapterOperation = "adapter.monitor.start"
	OpAdapterServeStart      AdapterOperation = "adapter.serve.start"
	OpAdapterSetupStart      AdapterOperation = "adapter.setup.start"
	OpAdapterSetupSubmit     AdapterOperation = "adapter.setup.submit"
	OpAdapterSetupStatus     AdapterOperation = "adapter.setup.status"
	OpAdapterSetupCancel     AdapterOperation = "adapter.setup.cancel"
	OpRecordsBackfill        AdapterOperation = "records.backfill"
	OpAdapterHealth          AdapterOperation = "adapter.health"
	OpAdapterConnectionsList AdapterOperation = "adapter.connections.list"
)

// ChannelCapabilities describes what a channel supports. Reported by the
// adapter via `info`, stored by NEX, served to context assembly so the
// agent knows how to format its responses.
type ChannelCapabilities struct {
	// Text limits
	TextLimit    int `json:"text_limit"`
	CaptionLimit int `json:"caption_limit,omitempty"`

	// Formatting
	SupportsMarkdown   bool   `json:"supports_markdown"`
	MarkdownFlavor     string `json:"markdown_flavor,omitempty"` // "standard", "discord", "telegram_html", "slack_mrkdwn"
	SupportsTables     bool   `json:"supports_tables"`
	SupportsCodeBlocks bool   `json:"supports_code_blocks"`

	// Features
	SupportsEmbeds     bool `json:"supports_embeds"`
	SupportsThreads    bool `json:"supports_threads"`
	SupportsReactions  bool `json:"supports_reactions"`
	SupportsPolls      bool `json:"supports_polls"`
	SupportsButtons    bool `json:"supports_buttons"`
	SupportsEdit       bool `json:"supports_edit"`
	SupportsDelete     bool `json:"supports_delete"`
	SupportsMedia      bool `json:"supports_media"`
	SupportsVoiceNotes bool `json:"supports_voice_notes"`

	// Behavioral
	SupportsStreamingEdit bool `json:"supports_streaming_edit"` // Can pseudo-stream by editing messages
}

// --- Canonical Inbound Records ---

type AdapterInboundRecord struct {
	Operation string                `json:"operation"`
	Routing   AdapterInboundRouting `json:"routing"`
	Payload   AdapterInboundPayload `json:"payload"`
}

// BackfillWindow is the exact provider-history interval requested by Nex.
// To is optional and represented by the zero value when absent.
type BackfillWindow struct {
	Since time.Time
	To    time.Time
}

type AdapterInboundRouting struct {
	Adapter            string         `json:"adapter,omitempty"`
	Platform           string         `json:"platform"`
	ConnectionID       string         `json:"connection_id"`
	ProviderAccountRef *string        `json:"provider_account_ref,omitempty"`
	SenderID           string         `json:"sender_id"`
	SenderName         string         `json:"sender_name,omitempty"`
	ReceiverID         string         `json:"receiver_id,omitempty"`
	ReceiverName       string         `json:"receiver_name,omitempty"`
	SpaceID            string         `json:"space_id,omitempty"`
	SpaceName          string         `json:"space_name,omitempty"`
	ContainerKind      string         `json:"container_kind"`
	ContainerID        string         `json:"container_id"`
	ContainerName      string         `json:"container_name,omitempty"`
	ThreadID           string         `json:"thread_id,omitempty"`
	ThreadName         string         `json:"thread_name,omitempty"`
	ReplyToID          string         `json:"reply_to_id,omitempty"`
	Metadata           map[string]any `json:"metadata,omitempty"`
}

type AdapterInboundPayload struct {
	// ExternalRecordID is provider-native object or event identity. It is never
	// the canonical Nex Record ID.
	ExternalRecordID   string         `json:"external_record_id"`
	SourceRecordType   *string        `json:"source_record_type,omitempty"`
	ProviderVersionRef *string        `json:"provider_version_ref,omitempty"`
	Timestamp          int64          `json:"timestamp"`
	Content            string         `json:"content"`
	ContentType        string         `json:"content_type"`
	Payload            map[string]any `json:"payload,omitempty"`
	Attachments        []Attachment   `json:"attachments,omitempty"`
	Recipients         []string       `json:"recipients,omitempty"`
	Metadata           map[string]any `json:"metadata,omitempty"`
}

// Attachment represents a media attachment on an event.
type Attachment struct {
	ID          string         `json:"id"`
	Filename    string         `json:"filename,omitempty"`
	MIMEType    string         `json:"mime_type"` // MIME type
	MediaType   string         `json:"media_type,omitempty"`
	Size        int64          `json:"size,omitempty"`
	URL         string         `json:"url,omitempty"`        // Remote URL
	LocalPath   string         `json:"local_path,omitempty"` // Local file path
	ContentHash string         `json:"content_hash,omitempty"`
	Metadata    map[string]any `json:"metadata,omitempty"`
}

// --- Shared Method Routing ---

type ChannelRef struct {
	Platform      string `json:"platform"`
	SpaceID       string `json:"space_id,omitempty"`
	ContainerKind string `json:"container_kind,omitempty"`
	ContainerID   string `json:"container_id,omitempty"`
	ThreadID      string `json:"thread_id,omitempty"`
}

// DeliveryError describes why a method-side communication action failed.
type DeliveryError struct {
	Type         string         `json:"type"` // "rate_limited", "permission_denied", "not_found", "content_rejected", "network", "unknown"
	Message      string         `json:"message"`
	RetryAfterMs int            `json:"retry_after_ms,omitempty"` // For rate_limited
	Retry        bool           `json:"retry"`                    // Whether NEX should retry
	Details      map[string]any `json:"details,omitempty"`        // Optional channel-specific debugging
}

// --- Health ---

// ConnectionAccountContact identifies the provider account or actor that a
// connection represents.
type ConnectionAccountContact struct {
	Platform  string `json:"platform"`
	SpaceID   string `json:"space_id"`
	ContactID string `json:"contact_id"`
}

// AdapterHealth is the structured output of a `health` command.
type AdapterHealth struct {
	Connected      bool                      `json:"connected"`
	ConnectionID   string                    `json:"connection_id"`
	Account        string                    `json:"account,omitempty"`
	AccountContact *ConnectionAccountContact `json:"account_contact,omitempty"`
	LastEventAt    int64                     `json:"last_event_at,omitempty"` // Unix ms
	Error          string                    `json:"error,omitempty"`
	Details        map[string]any            `json:"details,omitempty"`
}

// --- Accounts ---

// AdapterConnectionIdentity represents a configured account within the adapter.
type AdapterConnectionIdentity struct {
	ID            string `json:"id"`
	DisplayName   string `json:"display_name,omitempty"`
	Account       string `json:"account,omitempty"`
	CredentialRef string `json:"credential_ref,omitempty"` // "google/tnapathy@gmail.com"
	Status        string `json:"status"`                   // "ready", "active", "error"
}

// --- Adapter Control Session Protocol ---

// AdapterServeEndpoint is emitted via endpoint.upsert to declare an invokable endpoint.
type AdapterServeEndpoint struct {
	EndpointID  string          `json:"endpoint_id"`
	DisplayName string          `json:"display_name,omitempty"`
	Platform    string          `json:"platform,omitempty"`
	Caps        []string        `json:"caps"`
	Commands    []string        `json:"commands"`
	Permissions map[string]bool `json:"permissions,omitempty"`
}

// AdapterServeInvokeError is an optional structured error for invoke.result.
type AdapterServeInvokeError struct {
	Code    string `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
}

// AdapterServeInvokeRequestFrame is sent from runtime -> adapter over adapter.serve.start stdin.
type AdapterServeInvokeRequestFrame struct {
	Type           string `json:"type"` // "invoke.request"
	RequestID      string `json:"request_id"`
	EndpointID     string `json:"endpoint_id"`
	Command        string `json:"command"`
	Payload        any    `json:"payload,omitempty"`
	TimeoutMS      int    `json:"timeout_ms,omitempty"`
	IdempotencyKey string `json:"idempotency_key,omitempty"`
}

// AdapterServeInvokeCancelFrame is sent from runtime -> adapter to cancel an invoke.
type AdapterServeInvokeCancelFrame struct {
	Type      string `json:"type"` // "invoke.cancel"
	RequestID string `json:"request_id"`
}

// AdapterServeEndpointUpsertFrame is sent adapter -> runtime to register/update an endpoint.
type AdapterServeEndpointUpsertFrame struct {
	Type string `json:"type"` // "endpoint.upsert"
	AdapterServeEndpoint
}

// AdapterServeEndpointRemoveFrame is sent adapter -> runtime to remove an endpoint.
type AdapterServeEndpointRemoveFrame struct {
	Type       string `json:"type"` // "endpoint.remove"
	EndpointID string `json:"endpoint_id"`
}

// AdapterServeInvokeResultFrame is sent adapter -> runtime to resolve invoke requests.
type AdapterServeInvokeResultFrame struct {
	Type      string                   `json:"type"` // "invoke.result"
	RequestID string                   `json:"request_id"`
	OK        bool                     `json:"ok"`
	Payload   any                      `json:"payload,omitempty"`
	Error     *AdapterServeInvokeError `json:"error,omitempty"`
}

// AdapterServeRecordIngestFrame is sent adapter -> runtime to ingest canonical record envelopes.
type AdapterServeRecordIngestFrame struct {
	Type   string `json:"type"` // "record.ingest"
	Record any    `json:"record"`
}

// --- Streaming Protocol ---

// StreamEvent represents an event from NEX piped to the adapter's stdin during
// a streaming namespaced method invocation. Type determines which fields are
// populated.
type StreamEvent struct {
	Type string `json:"type"` // "stream_start", "token", "tool_status", "reasoning", "stream_end", "stream_error"

	// stream_start
	RunID        string      `json:"runId,omitempty"`
	SessionID    string      `json:"session_id,omitempty"`
	ConnectionID string      `json:"connection_id,omitempty"`
	Channel      *ChannelRef `json:"channel,omitempty"`
	ReplyToID    string      `json:"reply_to_id,omitempty"`

	// token, reasoning
	Text string `json:"text,omitempty"`

	// tool_status
	ToolName   string `json:"toolName,omitempty"`
	ToolCallID string `json:"toolCallId,omitempty"`
	Status     string `json:"status,omitempty"` // "started", "completed", "failed"
	Summary    string `json:"summary,omitempty"`

	// stream_end
	Final bool `json:"final,omitempty"`

	// stream_error
	ErrorMsg string `json:"error,omitempty"`
	Partial  bool   `json:"partial,omitempty"`
}

// AdapterStreamStatus is emitted by the adapter on stdout during streaming.
type AdapterStreamStatus struct {
	Type string `json:"type"` // "message_created", "message_updated", "message_sent", "error"

	// message_created, message_updated, message_sent
	MessageID string `json:"messageId,omitempty"`

	// message_updated
	Chars int `json:"chars,omitempty"`

	// message_sent
	IsFinal bool `json:"final,omitempty"`

	// error
	ErrorMsg string `json:"error,omitempty"`
}

// AdapterSetupStatus is the status emitted by adapter.setup.* operations.
type AdapterSetupStatus string

const (
	SetupStatusPending       AdapterSetupStatus = "pending"
	SetupStatusRequiresInput AdapterSetupStatus = "requires_input"
	SetupStatusCompleted     AdapterSetupStatus = "completed"
	SetupStatusFailed        AdapterSetupStatus = "failed"
	SetupStatusCancelled     AdapterSetupStatus = "cancelled"
)

// AdapterSetupRequest is the generic input for adapter.setup.* operations.
type AdapterSetupRequest struct {
	ConnectionID string         `json:"connection_id,omitempty"`
	SessionID    string         `json:"session_id,omitempty"`
	Payload      map[string]any `json:"payload,omitempty"`
}

// AdapterSetupResult is the generic output for adapter.setup.* operations.
type AdapterSetupResult struct {
	Status       AdapterSetupStatus `json:"status"`
	SessionID    string             `json:"session_id,omitempty"`
	ConnectionID string             `json:"connection_id,omitempty"`
	Service      string             `json:"service,omitempty"`
	Message      string             `json:"message,omitempty"`
	Instructions string             `json:"instructions,omitempty"`
	Fields       []AdapterAuthField `json:"fields,omitempty"`
	SecretFields map[string]string  `json:"secret_fields,omitempty"`
	Metadata     map[string]any     `json:"metadata,omitempty"`
}
