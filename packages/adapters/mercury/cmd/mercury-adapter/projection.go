package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/nexus-project/adapter-mercury/internal/catalog"
	nexadapter "github.com/nexus-project/adapter-sdk-go"
)

const (
	mercuryMonitorInterval      = 5 * time.Minute
	mercuryMonitorErrorBackoff  = 1 * time.Minute
	mercuryMonitorReplayWindow  = 30 * 24 * time.Hour // Mercury lists by creation time. Only this replay sees a later post or return.
	mercuryProjectionPageLimit  = 100
	mercuryProjectionPageSize   = 1000
	mercuryCaptureContract      = "nex_mercury_api_capture_v1"
	mercuryRecordContract       = "nex_mercury_record_v1"
	mercuryAttachmentIDContract = "nex_mercury_derived_attachment_identity_v1"
	mercuryProjectionRecordText = "Mercury provider snapshot"
)

type mercuryProjectionSource struct {
	OperationID  string
	Family       string
	ArrayField   string
	IDField      string
	TimestampKey []string
}

type mercuryProjectionFetch struct {
	Source         mercuryProjectionSource
	PathParameters map[string]any
	Query          map[string]any
}

type mercuryDateWindow struct {
	Start time.Time
	End   time.Time
}

var mercuryProjectionSources = map[string]mercuryProjectionSource{
	"getAccounts": {
		OperationID:  "getAccounts",
		Family:       "account_snapshot",
		ArrayField:   "accounts",
		IDField:      "id",
		TimestampKey: []string{"createdAt"},
	},
	"listCredit": {
		OperationID:  "listCredit",
		Family:       "account_snapshot",
		ArrayField:   "accounts",
		IDField:      "id",
		TimestampKey: []string{"createdAt"},
	},
	"listTransactions": {
		OperationID:  "listTransactions",
		Family:       "transaction_snapshot",
		ArrayField:   "transactions",
		IDField:      "id",
		TimestampKey: []string{"postedAt", "createdAt", "estimatedDeliveryDate"},
	},
	"getRecipients": {
		OperationID:  "getRecipients",
		Family:       "recipient_snapshot",
		ArrayField:   "recipients",
		IDField:      "id",
		TimestampKey: []string{"dateLastPaid"},
	},
	"listSendMoneyApprovalRequests": {
		OperationID:  "listSendMoneyApprovalRequests",
		Family:       "approval_request_snapshot",
		ArrayField:   "requests",
		IDField:      "requestId",
		TimestampKey: []string{"createdAt", "scheduledSendDate"},
	},
	"getAccountStatements": {
		OperationID:  "getAccountStatements",
		Family:       "statement_snapshot",
		ArrayField:   "statements",
		IDField:      "id",
		TimestampKey: []string{"endDate", "startDate"},
	},
}

func mercuryBackfill(ctx nexadapter.AdapterContext[*mercuryClient], window nexadapter.BackfillWindow, emit nexadapter.EmitFunc) error {
	if window.Since.IsZero() {
		return errors.New("Mercury backfill requires a nonzero start boundary")
	}
	if !window.To.IsZero() && window.To.Before(window.Since) {
		return errors.New("Mercury backfill end boundary precedes start boundary")
	}
	records, _, err := fetchMercuryProjection(ctx.Context, ctx.Client, window.Since.UTC(), window.To.UTC())
	if err != nil {
		return err
	}
	for _, record := range records {
		emit(record)
	}
	return nil
}

func mercuryMonitor(ctx nexadapter.AdapterContext[*mercuryClient], emit nexadapter.EmitFunc) error {
	poll := nexadapter.PollMonitor(nexadapter.PollConfig[nexadapter.AdapterInboundRecord]{
		Interval:      mercuryMonitorInterval,
		ErrorBackoff:  mercuryMonitorErrorBackoff,
		InitialCursor: time.Now().UTC().Add(-mercuryMonitorReplayWindow),
		Fetch: func(fetchContext context.Context, since time.Time) ([]nexadapter.AdapterInboundRecord, time.Time, error) {
			return fetchMercuryProjection(fetchContext, ctx.Client, since.UTC(), time.Time{})
		},
		MaxConsecutiveErrors: 5,
	})
	return poll(ctx.Context, ctx.ConnectionID, emit)
}

func fetchMercuryProjection(
	ctx context.Context,
	client *mercuryClient,
	since time.Time,
	to time.Time,
) ([]nexadapter.AdapterInboundRecord, time.Time, error) {
	if client == nil {
		return nil, time.Time{}, errors.New("missing Mercury client")
	}
	if since.IsZero() {
		return nil, time.Time{}, errors.New("Mercury projection requires a nonzero cursor")
	}
	if !to.IsZero() && to.Before(since) {
		return nil, time.Time{}, errors.New("Mercury projection end boundary precedes cursor")
	}
	capturedAt := time.Now().UTC()
	fetches := []mercuryProjectionFetch{}
	if client.role == rolePrimaryRead {
		fetches = append(fetches,
			mercuryProjectionFetch{
				Source: mercuryProjectionSources["getAccounts"],
				Query: map[string]any{
					"limit": mercuryProjectionPageSize,
					"order": "asc",
				},
			},
			mercuryProjectionFetch{
				Source: mercuryProjectionSources["listCredit"],
				Query: map[string]any{
					"limit": mercuryProjectionPageSize,
					"order": "asc",
				},
			},
			mercuryProjectionFetch{
				Source: mercuryProjectionSources["listTransactions"],
				Query: map[string]any{
					"start": since.UTC().Format(time.RFC3339),
					"limit": mercuryProjectionPageSize,
					"order": "asc",
				},
			},
		)
		if !to.IsZero() {
			fetches[len(fetches)-1].Query["end"] = to.UTC().Format(time.RFC3339)
		}
	}
	fetches = append(fetches,
		mercuryProjectionFetch{
			Source: mercuryProjectionSources["getRecipients"],
			Query: map[string]any{
				"limit": mercuryProjectionPageSize,
				"order": "asc",
			},
		},
		mercuryProjectionFetch{
			Source: mercuryProjectionSources["listSendMoneyApprovalRequests"],
			Query: map[string]any{
				"limit": mercuryProjectionPageSize,
			},
		},
	)

	records := []nexadapter.AdapterInboundRecord{}
	accountIDs := []string{}
	accountStatementStarts := map[string]time.Time{}
	for _, fetch := range fetches {
		response, err := invokeProjectionSource(ctx, client, fetch)
		if err != nil {
			return nil, time.Time{}, err
		}
		captureScopeSHA256, scopeErr := mercuryCaptureScopeSHA256(fetch.PathParameters)
		if scopeErr != nil {
			return nil, time.Time{}, scopeErr
		}
		projected, err := projectMercuryResponse(
			client,
			fetch.Source,
			response,
			capturedAt,
			captureScopeSHA256,
		)
		if err != nil {
			return nil, time.Time{}, err
		}
		records = append(records, projected...)
		if fetch.Source.OperationID == "getAccounts" {
			accountIDs, err = projectionProviderIDs(response, fetch.Source)
			if err != nil {
				return nil, time.Time{}, err
			}
			accountStatementStarts, err = projectionProviderTimestamps(response, fetch.Source, "createdAt", since)
			if err != nil {
				return nil, time.Time{}, err
			}
		}
	}

	if client.role == rolePrimaryRead {
		statementEnd := capturedAt
		if !to.IsZero() {
			statementEnd = to
		}
		for _, accountID := range accountIDs {
			statementStart := since
			if createdAt := accountStatementStarts[accountID]; createdAt.After(statementStart) {
				statementStart = createdAt
			}
			for _, statementWindow := range mercuryStatementDateWindows(statementStart, statementEnd) {
				fetch := mercuryProjectionFetch{
					Source: mercuryProjectionSources["getAccountStatements"],
					PathParameters: map[string]any{
						"accountId": accountID,
					},
					Query: map[string]any{
						"start": statementWindow.Start.Format("2006-01-02"),
						"end":   statementWindow.End.Format("2006-01-02"),
						"limit": mercuryProjectionPageSize,
						"order": "asc",
					},
				}
				response, err := invokeProjectionSource(ctx, client, fetch)
				if err != nil {
					return nil, time.Time{}, err
				}
				captureScopeSHA256, scopeErr := mercuryCaptureScopeSHA256(fetch.PathParameters)
				if scopeErr != nil {
					return nil, time.Time{}, scopeErr
				}
				projected, err := projectMercuryResponse(
					client,
					fetch.Source,
					response,
					capturedAt,
					captureScopeSHA256,
				)
				if err != nil {
					return nil, time.Time{}, err
				}
				records = append(records, projected...)
			}
		}
	}

	return records, capturedAt, nil
}

func mercuryStatementDateWindows(start, end time.Time) []mercuryDateWindow {
	start = time.Date(start.UTC().Year(), start.UTC().Month(), start.UTC().Day(), 0, 0, 0, 0, time.UTC)
	end = time.Date(end.UTC().Year(), end.UTC().Month(), end.UTC().Day(), 0, 0, 0, 0, time.UTC)
	if start.After(end) {
		return nil
	}
	windows := []mercuryDateWindow{}
	for !start.After(end) {
		windowEnd := start.AddDate(0, 3, -1)
		if windowEnd.After(end) {
			windowEnd = end
		}
		windows = append(windows, mercuryDateWindow{Start: start, End: windowEnd})
		start = windowEnd.AddDate(0, 0, 1)
	}
	return windows
}

func invokeProjectionSource(
	ctx context.Context,
	client *mercuryClient,
	fetch mercuryProjectionFetch,
) (*mercuryMethodResponse, error) {
	operation, err := mercuryOperation(fetch.Source.OperationID)
	if err != nil {
		return nil, err
	}
	payload := map[string]any{
		"path_parameters": fetch.PathParameters,
		"query":           fetch.Query,
		"auto_paginate":   true,
		"max_pages":       mercuryProjectionPageLimit,
	}
	if payload["path_parameters"] == nil {
		payload["path_parameters"] = map[string]any{}
	}
	if payload["query"] == nil {
		payload["query"] = map[string]any{}
	}
	response, err := client.invoke(ctx, operation, payload)
	if err != nil {
		return nil, fmt.Errorf("capture Mercury %s: %w", fetch.Source.OperationID, err)
	}
	if !response.Complete {
		return nil, fmt.Errorf("capture Mercury %s exceeded %d pages", fetch.Source.OperationID, mercuryProjectionPageLimit)
	}
	return response, nil
}

func mercuryOperation(operationID string) (catalog.Operation, error) {
	for _, operation := range catalog.MustOperations() {
		if operation.OperationID == operationID && operation.Visibility == "public" {
			return operation, nil
		}
	}
	return catalog.Operation{}, fmt.Errorf("Mercury operation %s is absent", operationID)
}

func projectMercuryResponse(
	client *mercuryClient,
	source mercuryProjectionSource,
	response *mercuryMethodResponse,
	capturedAt time.Time,
	captureScopeSHA256Values ...string,
) ([]nexadapter.AdapterInboundRecord, error) {
	if client == nil || response == nil {
		return nil, errors.New("Mercury projection requires client and response")
	}
	if response.ProviderWriteAttempted {
		return nil, errors.New("Mercury read projection observed a provider write attempt")
	}
	if response.ProviderOperationID != source.OperationID {
		return nil, errors.New("Mercury response operation mismatch")
	}
	if response.ConnectionRole != string(client.role) {
		return nil, errors.New("Mercury response connection-role mismatch")
	}
	if !response.Complete {
		return nil, errors.New("Mercury projection refuses an incomplete provider capture")
	}
	if response.PageCount != len(response.Pages) || response.ProviderCalls < len(response.Pages) {
		return nil, errors.New("Mercury response page inventory is inconsistent")
	}
	captureScopeSHA256, err := mercuryCaptureScopeSHA256(nil)
	if err != nil {
		return nil, err
	}
	if len(captureScopeSHA256Values) > 0 {
		captureScopeSHA256 = strings.TrimSpace(captureScopeSHA256Values[0])
	}
	if len(captureScopeSHA256Values) > 1 || len(captureScopeSHA256) != 64 {
		return nil, errors.New("Mercury capture scope SHA-256 is invalid")
	}
	if _, err := hex.DecodeString(captureScopeSHA256); err != nil {
		return nil, errors.New("Mercury capture scope SHA-256 is invalid")
	}
	records := []nexadapter.AdapterInboundRecord{}
	for pageIndex, page := range response.Pages {
		if page.HTTPStatus != http.StatusOK {
			return nil, fmt.Errorf("Mercury %s page %d is not HTTP 200", source.OperationID, pageIndex+1)
		}
		if !strings.HasPrefix(strings.ToLower(page.ContentType), "application/json") {
			return nil, fmt.Errorf("Mercury %s page %d is not JSON", source.OperationID, pageIndex+1)
		}
		if page.BodyEncoding != "utf8_json" {
			return nil, fmt.Errorf("Mercury %s projection requires JSON UTF-8", source.OperationID)
		}
		if page.RequestAttempts < 1 || page.RequestAttempts > maxGETAttempts {
			return nil, fmt.Errorf("Mercury %s page %d has invalid attempt count", source.OperationID, pageIndex+1)
		}
		bodyBytes := []byte(page.Body)
		digest := sha256.Sum256(bodyBytes)
		if hex.EncodeToString(digest[:]) != page.BodySHA256 {
			return nil, fmt.Errorf("Mercury %s page %d digest mismatch", source.OperationID, pageIndex+1)
		}
		rows, err := projectionRows(bodyBytes, source.ArrayField)
		if err != nil {
			return nil, fmt.Errorf("Mercury %s page %d: %w", source.OperationID, pageIndex+1, err)
		}
		for _, row := range rows {
			rowRecords, err := buildMercuryRecords(client, source, row, capturedAt)
			if err != nil {
				return nil, fmt.Errorf("Mercury %s page %d: %w", source.OperationID, pageIndex+1, err)
			}
			records = append(records, rowRecords...)
		}
		receipt, err := buildMercuryCaptureReceipt(
			client,
			source,
			page,
			pageIndex+1,
			len(rows),
			capturedAt,
			captureScopeSHA256,
		)
		if err != nil {
			return nil, err
		}
		records = append(records, receipt)
	}
	return records, nil
}

func mercuryCaptureScopeSHA256(pathParameters map[string]any) (string, error) {
	if pathParameters == nil {
		pathParameters = map[string]any{}
	}
	canonical, err := json.Marshal(pathParameters)
	if err != nil {
		return "", fmt.Errorf("canonicalize Mercury capture scope: %w", err)
	}
	return sha256Hex(canonical), nil
}

func projectionRows(body []byte, arrayField string) ([]json.RawMessage, error) {
	var page map[string]json.RawMessage
	if err := json.Unmarshal(body, &page); err != nil {
		return nil, fmt.Errorf("parse provider page: %w", err)
	}
	rawRows, exists := page[arrayField]
	if !exists {
		return nil, fmt.Errorf("provider page omitted %s", arrayField)
	}
	var rows []json.RawMessage
	if err := json.Unmarshal(rawRows, &rows); err != nil {
		return nil, fmt.Errorf("parse provider rows: %w", err)
	}
	return rows, nil
}

func projectionProviderIDs(response *mercuryMethodResponse, source mercuryProjectionSource) ([]string, error) {
	ids := []string{}
	for _, page := range response.Pages {
		if page.BodyEncoding != "utf8_json" {
			return nil, errors.New("provider identifiers require JSON UTF-8")
		}
		rows, err := projectionRows([]byte(page.Body), source.ArrayField)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			object, _, err := canonicalProviderObject(row, "")
			if err != nil {
				return nil, err
			}
			id, err := requiredProviderID(object, source.IDField)
			if err != nil {
				return nil, err
			}
			ids = append(ids, id)
		}
	}
	return ids, nil
}

func projectionProviderTimestamps(
	response *mercuryMethodResponse,
	source mercuryProjectionSource,
	timestampField string,
	fallback time.Time,
) (map[string]time.Time, error) {
	result := map[string]time.Time{}
	for _, page := range response.Pages {
		if page.BodyEncoding != "utf8_json" {
			return nil, errors.New("provider timestamps require JSON UTF-8")
		}
		rows, err := projectionRows([]byte(page.Body), source.ArrayField)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			object, _, err := canonicalProviderObject(row, "")
			if err != nil {
				return nil, err
			}
			id, err := requiredProviderID(object, source.IDField)
			if err != nil {
				return nil, err
			}
			result[id] = providerTimestamp(object, []string{timestampField}, fallback)
		}
	}
	return result, nil
}

func buildMercuryRecords(
	client *mercuryClient,
	source mercuryProjectionSource,
	raw json.RawMessage,
	capturedAt time.Time,
) ([]nexadapter.AdapterInboundRecord, error) {
	object, canonical, err := canonicalProviderObject(raw, source.Family)
	if err != nil {
		return nil, err
	}
	providerID, err := requiredProviderID(object, source.IDField)
	if err != nil {
		return nil, err
	}
	occurredAt := providerTimestamp(object, source.TimestampKey, capturedAt)
	records := []nexadapter.AdapterInboundRecord{
		newMercuryRecord(client, source.Family, providerID, canonical, object, source.OperationID, occurredAt, capturedAt, nil),
	}
	if source.Family == "transaction_snapshot" {
		if requestID := optionalProviderID(object, "requestId"); requestID != "" {
			records = append(records, newMercuryRecord(
				client,
				"payment_snapshot",
				requestID,
				canonical,
				object,
				source.OperationID,
				occurredAt,
				capturedAt,
				nil,
			))
		}
	}
	if source.Family == "approval_request_snapshot" {
		if scheduledDate := optionalProviderID(object, "scheduledSendDate"); scheduledDate != "" {
			records = append(records, newMercuryRecord(
				client,
				"scheduled_payment_observation",
				providerID,
				canonical,
				object,
				source.OperationID,
				occurredAt,
				capturedAt,
				nil,
			))
		}
	}
	attachmentOccurrences := map[string]int{}
	for _, attachment := range embeddedAttachments(object) {
		attachmentObject, attachmentCanonical, err := canonicalProviderObject(attachment, "attachment_snapshot")
		if err != nil {
			return nil, err
		}
		attachmentID, identityMetadata, err := mercuryAttachmentProviderID(
			providerID,
			attachmentObject,
			attachmentOccurrences,
		)
		if err != nil {
			return nil, err
		}
		records = append(records, newMercuryRecord(
			client,
			"attachment_snapshot",
			attachmentID,
			attachmentCanonical,
			attachmentObject,
			source.OperationID,
			occurredAt,
			capturedAt,
			identityMetadata,
		))
	}
	return records, nil
}

func mercuryAttachmentProviderID(
	parentProviderID string,
	attachment map[string]any,
	occurrences map[string]int,
) (string, map[string]any, error) {
	if providerID := optionalProviderID(attachment, "id"); providerID != "" {
		return providerID, nil, nil
	}
	fileName := firstNonBlank(
		stringValue(attachment["fileName"]),
		stringValue(attachment["filename"]),
	)
	attachmentType := stringValue(attachment["attachmentType"])
	if fileName == "" && attachmentType == "" {
		return "", nil, errors.New("embedded Mercury attachment omitted id, filename, and attachmentType")
	}
	if strings.TrimSpace(parentProviderID) == "" {
		return "", nil, errors.New("embedded Mercury attachment requires its parent provider id")
	}
	identityBasis := strings.Join([]string{
		strings.TrimSpace(parentProviderID),
		strings.TrimSpace(attachmentType),
		strings.TrimSpace(fileName),
	}, "\x00")
	occurrences[identityBasis]++
	occurrence := occurrences[identityBasis]
	identityDigest := sha256Hex([]byte(fmt.Sprintf("%s\x00%d", identityBasis, occurrence)))
	return "derived_attachment_" + identityDigest, map[string]any{
		"provider_object_identity_contract": mercuryAttachmentIDContract,
		"parent_provider_object_id":         strings.TrimSpace(parentProviderID),
		"attachment_occurrence":             occurrence,
	}, nil
}

func removeAccessQuery(attachment map[string]any) {
	link, _ := attachment["url"].(string)
	if path, _, found := strings.Cut(link, "?"); found && (strings.HasPrefix(path, "https://") || strings.HasPrefix(path, "http://")) {
		attachment["url"] = path
	}
}

func canonicalProviderObject(raw json.RawMessage, family string) (map[string]any, []byte, error) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var object map[string]any
	if err := decoder.Decode(&object); err != nil {
		return nil, nil, fmt.Errorf("parse provider object: %w", err)
	}
	if len(object) == 0 {
		return nil, nil, errors.New("provider object is empty")
	}
	// Keep the payment and transaction evidence exact. Only snapshot
	// attachments use the stable path. The capture page retains every link.
	switch family {
	case "attachment_snapshot":
		removeAccessQuery(object)
	case "recipient_snapshot", "approval_request_snapshot":
		attachments, _ := object["attachments"].([]any)
		for _, item := range attachments {
			attachment, _ := item.(map[string]any)
			removeAccessQuery(attachment)
		}
	}
	canonical, err := json.Marshal(object)
	if err != nil {
		return nil, nil, fmt.Errorf("canonicalize provider object: %w", err)
	}
	return object, canonical, nil
}

func requiredProviderID(object map[string]any, field string) (string, error) {
	id := optionalProviderID(object, field)
	if id == "" {
		return "", fmt.Errorf("provider object omitted %s", field)
	}
	return id, nil
}

func optionalProviderID(object map[string]any, field string) string {
	value, exists := object[field]
	if !exists || value == nil {
		return ""
	}
	switch typed := value.(type) {
	case string:
		return strings.TrimSpace(typed)
	case json.Number:
		return strings.TrimSpace(typed.String())
	default:
		return ""
	}
}

func providerTimestamp(object map[string]any, keys []string, fallback time.Time) time.Time {
	for _, key := range keys {
		value, ok := object[key].(string)
		if !ok || strings.TrimSpace(value) == "" {
			continue
		}
		if parsed, err := time.Parse(time.RFC3339Nano, value); err == nil {
			return parsed.UTC()
		}
		if parsed, err := time.Parse("2006-01-02", value); err == nil {
			return parsed.UTC()
		}
	}
	return fallback.UTC()
}

func embeddedAttachments(object map[string]any) []json.RawMessage {
	raw, exists := object["attachments"]
	if !exists || raw == nil {
		return nil
	}
	items, ok := raw.([]any)
	if !ok {
		return nil
	}
	attachments := make([]json.RawMessage, 0, len(items))
	for _, item := range items {
		encoded, err := json.Marshal(item)
		if err == nil {
			attachments = append(attachments, encoded)
		}
	}
	return attachments
}

func newMercuryRecord(
	client *mercuryClient,
	family string,
	providerID string,
	canonical []byte,
	object map[string]any,
	operationID string,
	occurredAt time.Time,
	capturedAt time.Time,
	identityMetadata map[string]any,
) nexadapter.AdapterInboundRecord {
	digest := sha256.Sum256(canonical)
	snapshotSHA256 := hex.EncodeToString(digest[:])
	safeProviderID := nexadapter.SafeIDToken(providerID)
	evidenceMetadata := map[string]any{
		"contract":                        mercuryRecordContract,
		"provider":                        "mercury",
		"environment":                     "production",
		"connection_role":                 string(client.role),
		"record_family":                   family,
		"provider_object_id":              providerID,
		"provider_object_id_sha256":       sha256Hex([]byte(providerID)),
		"provider_operation_id":           operationID,
		"provider_payload":                object,
		"provider_payload_canonical_json": string(canonical),
		"provider_payload_sha256":         snapshotSHA256,
		"captured_at":                     capturedAt.Format(time.RFC3339Nano),
		"provider_write_authority":        false,
		"journal_authority":               false,
		"payment_authority":               false,
		"tax_authority":                   false,
		"distribution_authority":          false,
		"cutover_authority":               false,
		"connection_id":                   client.connectionID,
		"credential_ref":                  client.credentialRef,
		"logical_row_id":                  providerID,
		"snapshot_sha256":                 snapshotSHA256,
	}
	for key, value := range identityMetadata {
		evidenceMetadata[key] = value
	}
	var providerAccountRef *string
	accountID := firstNonBlank(
		optionalProviderID(object, "accountId"),
		optionalProviderID(object, "sourceAccountId"),
		optionalProviderID(object, "mercuryAccountId"),
	)
	if family == "account_snapshot" {
		accountID = providerID
	}
	if accountID != "" {
		providerAccountRef = &accountID
	}
	sourceRecordType := family
	return nexadapter.AdapterInboundRecord{
		Operation: "record.ingest",
		Routing: nexadapter.AdapterInboundRouting{
			Adapter:            platformID,
			Platform:           platformID,
			ConnectionID:       client.connectionID,
			ProviderAccountRef: providerAccountRef,
			SenderID:           "mercury",
			SenderName:         "Mercury",
			ReceiverID:         client.connectionID,
			SpaceID:            "moonsleep",
			SpaceName:          "MoonSleep",
			ContainerKind:      "group",
			ContainerID:        family,
			ContainerName:      family,
			ThreadID:           fmt.Sprintf("mercury:%s:%s", family, safeProviderID),
			ThreadName:         providerID,
			Metadata: map[string]any{
				"family":                family,
				"provider_operation_id": operationID,
				"connection_role":       string(client.role),
			},
		},
		Payload: nexadapter.AdapterInboundPayload{
			ExternalRecordID: providerID,
			SourceRecordType: &sourceRecordType,
			Timestamp:        occurredAt.UnixMilli(),
			Content:          fmt.Sprintf("%s family=%s provider_id=%s", mercuryProjectionRecordText, family, providerID),
			ContentType:      "application/json",
			Payload: map[string]any{
				"provider_object_json":   string(canonical),
				"provider_object_sha256": snapshotSHA256,
			},
			Metadata: evidenceMetadata,
		},
	}
}

func buildMercuryCaptureReceipt(
	client *mercuryClient,
	source mercuryProjectionSource,
	page mercuryMethodPage,
	pageNumber int,
	rowCount int,
	capturedAt time.Time,
	captureScopeSHA256 string,
) (nexadapter.AdapterInboundRecord, error) {
	if strings.TrimSpace(page.BodySHA256) == "" {
		return nexadapter.AdapterInboundRecord{}, errors.New("Mercury capture receipt requires page SHA-256")
	}
	if len(strings.TrimSpace(captureScopeSHA256)) != 64 {
		return nexadapter.AdapterInboundRecord{}, errors.New("Mercury capture receipt requires scope SHA-256")
	}
	if _, err := hex.DecodeString(captureScopeSHA256); err != nil {
		return nexadapter.AdapterInboundRecord{}, errors.New("Mercury capture receipt requires scope SHA-256")
	}
	// A response body may be byte-identical on consecutive polls.  The capture
	// receipt represents an observation occurrence, so its immutable external
	// identity must bind the capture clock as well as operation, page and body.
	receiptID := fmt.Sprintf(
		"%s:%s:%s:%03d:%s",
		capturedAt.UTC().Format(time.RFC3339Nano),
		source.OperationID,
		captureScopeSHA256,
		pageNumber,
		page.BodySHA256,
	)
	safeConnection := nexadapter.SafeIDToken(client.connectionID)
	sourceRecordType := "api_capture_receipt"
	evidenceMetadata := map[string]any{
		"contract":                 mercuryCaptureContract,
		"provider":                 "mercury",
		"environment":              "production",
		"connection_role":          string(client.role),
		"record_family":            "api_capture_receipt",
		"provider_operation_id":    source.OperationID,
		"capture_scope_sha256":     captureScopeSHA256,
		"page_number":              pageNumber,
		"row_count":                rowCount,
		"http_status":              page.HTTPStatus,
		"content_type":             page.ContentType,
		"body_encoding":            page.BodyEncoding,
		"provider_response_body":   page.Body,
		"provider_response_sha256": page.BodySHA256,
		"next_page":                page.NextPage,
		"request_attempts":         page.RequestAttempts,
		"captured_at":              capturedAt.Format(time.RFC3339Nano),
		"provider_write_attempted": false,
		"provider_write_authority": false,
		"journal_authority":        false,
		"payment_authority":        false,
		"tax_authority":            false,
		"distribution_authority":   false,
		"cutover_authority":        false,
		"connection_id":            client.connectionID,
		"credential_ref":           client.credentialRef,
		"snapshot_sha256":          page.BodySHA256,
	}
	return nexadapter.AdapterInboundRecord{
		Operation: "record.ingest",
		Routing: nexadapter.AdapterInboundRouting{
			Adapter:       platformID,
			Platform:      platformID,
			ConnectionID:  client.connectionID,
			SenderID:      "mercury",
			SenderName:    "Mercury",
			ReceiverID:    client.connectionID,
			SpaceID:       "moonsleep",
			SpaceName:     "MoonSleep",
			ContainerKind: "group",
			ContainerID:   "api_capture_receipt",
			ContainerName: "API capture receipts",
			ThreadID: fmt.Sprintf(
				"mercury:api_capture_receipt:%s:%s",
				source.OperationID,
				captureScopeSHA256,
			),
			ThreadName: source.OperationID,
			Metadata: map[string]any{
				"family":                "api_capture_receipt",
				"provider_operation_id": source.OperationID,
				"connection_role":       string(client.role),
			},
		},
		Payload: nexadapter.AdapterInboundPayload{
			ExternalRecordID: fmt.Sprintf("mercury:%s:api_capture_receipt:%s", safeConnection, nexadapter.SafeIDToken(receiptID)),
			SourceRecordType: &sourceRecordType,
			Timestamp:        capturedAt.UnixMilli(),
			Content:          fmt.Sprintf("Mercury API capture operation=%s page=%d rows=%d", source.OperationID, pageNumber, rowCount),
			ContentType:      "application/json",
			Payload: map[string]any{
				"provider_object_json":   page.Body,
				"provider_object_sha256": page.BodySHA256,
			},
			Metadata: evidenceMetadata,
		},
	}, nil
}

func sha256Hex(value []byte) string {
	digest := sha256.Sum256(value)
	return hex.EncodeToString(digest[:])
}
