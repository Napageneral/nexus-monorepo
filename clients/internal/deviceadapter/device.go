package deviceadapter

import (
	"context"
	"fmt"
	"os"
	"strings"
	"time"

	nexadapter "github.com/nexus-project/adapter-sdk-go"
)

type Device struct {
	Platform            string
	RequiresPermissions bool
	Label               string
	Caps                []string
	Commands            []string
	Name                string
	Version             string
	Icon                string
	SetupGuide          string
}

func (d Device) Config() nexadapter.DefineAdapterConfig[struct{}] {
	return nexadapter.DefineAdapterConfig[struct{}]{
		Platform: d.Platform,
		Name:     d.Name,
		Version:  d.Version,
		Connection: nexadapter.ConnectionHandlers[struct{}]{
			Connections: func(ctx nexadapter.AdapterContext[struct{}]) ([]nexadapter.AdapterConnectionIdentity, error) {
				return d.connections(ctx.Context)
			},
			Health: func(ctx nexadapter.AdapterContext[struct{}]) (*nexadapter.AdapterHealth, error) {
				return d.health(ctx.Context, ctx.ConnectionID)
			},
		},
		Setup: nexadapter.SetupHandlers[struct{}]{
			Start: func(ctx nexadapter.AdapterContext[struct{}], req nexadapter.AdapterSetupRequest) (*nexadapter.AdapterSetupResult, error) {
				return d.setupStart(ctx.Context, req)
			},
			Submit: func(ctx nexadapter.AdapterContext[struct{}], req nexadapter.AdapterSetupRequest) (*nexadapter.AdapterSetupResult, error) {
				return d.SetupSubmit(ctx.Context, req)
			},
			Status: func(ctx nexadapter.AdapterContext[struct{}], req nexadapter.AdapterSetupRequest) (*nexadapter.AdapterSetupResult, error) {
				return d.setupStatus(ctx.Context, req)
			},
			Cancel: func(ctx nexadapter.AdapterContext[struct{}], req nexadapter.AdapterSetupRequest) (*nexadapter.AdapterSetupResult, error) {
				return d.setupCancel(ctx.Context, req)
			},
		},
		ServeStart:        d.ServeStart,
		Methods:           map[string]nexadapter.DeclaredMethod[struct{}]{},
		CredentialService: "device",
		MultiAccount:      true,
		Auth: &nexadapter.AdapterAuthManifest{
			Methods: []nexadapter.AdapterAuthMethod{
				{
					ID:      "device_" + d.Platform + "_pairing",
					Type:    "custom_flow",
					Label:   "Connect " + d.Label + " Companion",
					Icon:    d.Icon,
					Service: "device-" + d.Platform,
					Fields:  d.setupFields(),
				},
			},
			SetupGuide: d.SetupGuide,
		},
		Capabilities: nexadapter.ChannelCapabilities{
			TextLimit:             20000,
			SupportsMarkdown:      false,
			MarkdownFlavor:        "standard",
			SupportsTables:        false,
			SupportsCodeBlocks:    false,
			SupportsEmbeds:        false,
			SupportsThreads:       false,
			SupportsReactions:     false,
			SupportsPolls:         false,
			SupportsButtons:       false,
			SupportsEdit:          false,
			SupportsDelete:        false,
			SupportsMedia:         false,
			SupportsVoiceNotes:    false,
			SupportsStreamingEdit: false,
		},
	}
}

func (d Device) connections(_ context.Context) ([]nexadapter.AdapterConnectionIdentity, error) {
	return []nexadapter.AdapterConnectionIdentity{
		{
			ID:            "default",
			DisplayName:   "Default " + d.Label + " host",
			CredentialRef: "device/default",
			Status:        "ready",
		},
	}, nil
}

func (d Device) health(_ context.Context, connectionID string) (*nexadapter.AdapterHealth, error) {
	return &nexadapter.AdapterHealth{
		Connected:    envBool("NEXUS_DEVICE_"+strings.ToUpper(d.Platform)+"_CONNECTED", true),
		ConnectionID: fallbackConnectionID(connectionID),
		LastEventAt:  time.Now().UnixMilli(),
		Details: map[string]any{
			"platform":   d.Platform,
			"mode":       "device_control",
			"caps":       d.Caps,
			"commands":   len(d.Commands),
			"adapter_id": d.Platform,
		},
	}, nil
}

func (d Device) ServeStart(ctx context.Context, connectionID string, session *nexadapter.ServeSession) error {
	endpoint := nexadapter.AdapterServeEndpoint{
		EndpointID:  d.endpointID(connectionID),
		DisplayName: d.Label + " Companion",
		Platform:    d.Platform,
		Caps:        append([]string{}, d.Caps...),
		Commands:    append([]string{}, d.Commands...),
		Permissions: map[string]bool{},
	}
	if err := session.UpsertEndpoint(endpoint); err != nil {
		return err
	}

	allowed := make(map[string]struct{}, len(endpoint.Commands))
	for _, command := range endpoint.Commands {
		allowed[command] = struct{}{}
	}

	return session.Serve(ctx, nexadapter.ServeHandlers{
		OnInvoke: func(_ context.Context, frame nexadapter.AdapterServeInvokeRequestFrame) (*nexadapter.AdapterServeInvokeResultFrame, error) {
			if _, ok := allowed[strings.TrimSpace(frame.Command)]; !ok {
				return &nexadapter.AdapterServeInvokeResultFrame{
					Type:      "invoke.result",
					RequestID: frame.RequestID,
					OK:        false,
					Error: &nexadapter.AdapterServeInvokeError{
						Code:    "INVALID_REQUEST",
						Message: "unknown " + d.Label + " device command",
					},
				}, nil
			}
			return &nexadapter.AdapterServeInvokeResultFrame{
				Type:      "invoke.result",
				RequestID: frame.RequestID,
				OK:        true,
				Payload: map[string]any{
					"platform":         d.Platform,
					"endpoint_id":      endpoint.EndpointID,
					"command":          frame.Command,
					"connection":       fallbackConnectionID(connectionID),
					"received_payload": frame.Payload,
					"status":           "stubbed",
				},
			}, nil
		},
	})
}

func (d Device) SetupSubmit(_ context.Context, req nexadapter.AdapterSetupRequest) (*nexadapter.AdapterSetupResult, error) {
	if !payloadConfirmed(req.Payload, "confirm_companion_installed") ||
		(d.RequiresPermissions && !payloadConfirmed(req.Payload, "confirm_permissions_granted")) ||
		!payloadConfirmed(req.Payload, "confirm_paired") {
		message := "Setup incomplete: install companion and approve pairing first."
		if d.RequiresPermissions {
			message = "Setup incomplete: install companion, grant permissions, and approve pairing first."
		}
		return d.requiresSetupInput(req, message), nil
	}
	return &nexadapter.AdapterSetupResult{
		Status:       nexadapter.SetupStatusCompleted,
		SessionID:    d.setupSessionID(req.SessionID),
		ConnectionID: fallbackConnectionID(req.ConnectionID),
		Service:      "device-" + d.Platform,
		Message:      d.Label + " companion setup completed.",
		Metadata: map[string]any{
			"platform":  d.Platform,
			"endpoint":  d.endpointID(req.ConnectionID),
			"completed": true,
		},
	}, nil
}

func (d Device) setupCancel(_ context.Context, req nexadapter.AdapterSetupRequest) (*nexadapter.AdapterSetupResult, error) {
	return &nexadapter.AdapterSetupResult{
		Status:       nexadapter.SetupStatusCancelled,
		SessionID:    d.setupSessionID(req.SessionID),
		ConnectionID: fallbackConnectionID(req.ConnectionID),
		Service:      "device-" + d.Platform,
		Message:      d.Label + " companion setup cancelled.",
	}, nil
}

func (d Device) setupStatus(_ context.Context, req nexadapter.AdapterSetupRequest) (*nexadapter.AdapterSetupResult, error) {
	instructions := "Submit confirm_companion_installed=yes and confirm_paired=yes to complete setup."
	if d.RequiresPermissions {
		instructions = "Submit confirm_companion_installed=yes, confirm_permissions_granted=yes, and confirm_paired=yes."
	}
	return &nexadapter.AdapterSetupResult{
		Status:       nexadapter.SetupStatusPending,
		SessionID:    d.setupSessionID(req.SessionID),
		ConnectionID: fallbackConnectionID(req.ConnectionID),
		Service:      "device-" + d.Platform,
		Message:      "Awaiting setup confirmation.",
		Instructions: instructions,
		Fields:       d.setupFields(),
	}, nil
}

func (d Device) setupStart(_ context.Context, req nexadapter.AdapterSetupRequest) (*nexadapter.AdapterSetupResult, error) {
	message := "Confirm " + d.Label + " companion install and pairing to complete setup."
	if d.RequiresPermissions {
		message = "Confirm " + d.Label + " companion install, permissions, and pairing to complete setup."
	}
	return d.requiresSetupInput(req, message), nil
}

func (d Device) requiresSetupInput(req nexadapter.AdapterSetupRequest, message string) *nexadapter.AdapterSetupResult {
	instructions := "Install the " + d.Label + " companion app, connect it to runtime, then approve device pairing."
	if d.RequiresPermissions {
		instructions = "Install the " + d.Label + " companion app, grant required permissions, then approve pairing."
	}
	return &nexadapter.AdapterSetupResult{
		Status:       nexadapter.SetupStatusRequiresInput,
		SessionID:    d.setupSessionID(req.SessionID),
		ConnectionID: fallbackConnectionID(req.ConnectionID),
		Service:      "device-" + d.Platform,
		Message:      message,
		Instructions: instructions,
		Fields:       d.setupFields(),
	}
}

func (d Device) setupFields() []nexadapter.AdapterAuthField {
	fields := []nexadapter.AdapterAuthField{
		{
			Name:        "endpoint_hint",
			Label:       "Expected endpoint ID (optional)",
			Type:        "text",
			Required:    false,
			Placeholder: d.Platform + "-my-device",
		},
		{
			Name:     "confirm_companion_installed",
			Label:    "Companion app installed",
			Type:     "select",
			Required: true,
			Options: []nexadapter.AdapterAuthFieldOption{
				{Label: "Yes", Value: "yes"},
				{Label: "Not yet", Value: "no"},
			},
		},
	}
	if d.RequiresPermissions {
		fields = append(fields, nexadapter.AdapterAuthField{
			Name:     "confirm_permissions_granted",
			Label:    "Permissions granted",
			Type:     "select",
			Required: true,
			Options: []nexadapter.AdapterAuthFieldOption{
				{Label: "Yes", Value: "yes"},
				{Label: "Not yet", Value: "no"},
			},
		})
	}
	return append(fields, nexadapter.AdapterAuthField{
		Name:     "confirm_paired",
		Label:    "Device pairing approved",
		Type:     "select",
		Required: true,
		Options: []nexadapter.AdapterAuthFieldOption{
			{Label: "Yes", Value: "yes"},
			{Label: "Not yet", Value: "no"},
		},
	})
}

func (d Device) setupSessionID(sessionID string) string {
	trimmed := strings.TrimSpace(sessionID)
	if trimmed == "" {
		return fmt.Sprintf("%s-setup-%d", d.Platform, time.Now().UnixNano())
	}
	return trimmed
}

func payloadConfirmed(payload map[string]any, key string) bool {
	if payload == nil {
		return false
	}
	raw, ok := payload[key]
	if !ok {
		return false
	}
	switch value := raw.(type) {
	case bool:
		return value
	case string:
		normalized := strings.ToLower(strings.TrimSpace(value))
		return normalized == "yes" || normalized == "true" || normalized == "1"
	case float64:
		return value == 1
	case int:
		return value == 1
	default:
		return false
	}
}

func envBool(name string, fallback bool) bool {
	raw := strings.TrimSpace(strings.ToLower(os.Getenv(name)))
	if raw == "" {
		return fallback
	}
	return raw == "1" || raw == "true" || raw == "yes" || raw == "y"
}

func (d Device) endpointID(connectionID string) string {
	if value := strings.TrimSpace(os.Getenv("NEXUS_DEVICE_" + strings.ToUpper(d.Platform) + "_ENDPOINT_ID")); value != "" {
		return value
	}
	return fmt.Sprintf("%s-%s", d.Platform, sanitizeToken(fallbackConnectionID(connectionID)))
}

func fallbackConnectionID(connectionID string) string {
	trimmed := strings.TrimSpace(strings.ToLower(connectionID))
	if trimmed == "" {
		return "default"
	}
	return trimmed
}

func sanitizeToken(raw string) string {
	trimmed := strings.TrimSpace(strings.ToLower(raw))
	if trimmed == "" {
		return "default"
	}
	var b strings.Builder
	for _, ch := range trimmed {
		switch {
		case ch >= 'a' && ch <= 'z':
			b.WriteRune(ch)
		case ch >= '0' && ch <= '9':
			b.WriteRune(ch)
		case ch == '-', ch == '_', ch == '.':
			b.WriteRune(ch)
		default:
			b.WriteByte('-')
		}
	}
	value := strings.Trim(b.String(), "-._")
	if value == "" {
		return "default"
	}
	return value
}
