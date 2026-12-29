package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	nexadapter "github.com/nexus-project/adapter-sdk-go"
)

func TestProjectionCreatesCompleteSnapshotAndExactCaptureReceipt(t *testing.T) {
	body := `{
  "accounts": [
    {"id":"acct_1","createdAt":"2026-07-24T10:00:00Z","availableBalance":42.50}
  ],
  "page":{"nextPage":null}
}`
	response := projectionResponse("getAccounts", body)
	client := &mercuryClient{
		connectionID:  "mercury-primary",
		credentialRef: "mercury/moonsleep-production",
		role:          rolePrimaryRead,
	}
	capturedAt := time.Date(2026, 7, 24, 12, 0, 0, 0, time.UTC)
	records, err := projectMercuryResponse(
		client,
		mercuryProjectionSources["getAccounts"],
		response,
		capturedAt,
	)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 2 {
		t.Fatalf("records = %d, want snapshot + receipt", len(records))
	}

	snapshot := records[0]
	if snapshot.Operation != "record.ingest" ||
		snapshot.Routing.ContainerID != "account_snapshot" ||
		snapshot.Routing.ThreadID != "mercury:account_snapshot:acct_1" ||
		snapshot.Routing.ProviderAccountRef == nil ||
		*snapshot.Routing.ProviderAccountRef != "acct_1" {
		t.Fatalf("snapshot routing = %#v", snapshot.Routing)
	}
	if snapshot.Payload.Timestamp != time.Date(2026, 7, 24, 10, 0, 0, 0, time.UTC).UnixMilli() {
		t.Fatalf("snapshot timestamp = %d", snapshot.Payload.Timestamp)
	}
	if snapshot.Payload.ExternalRecordID != "acct_1" ||
		snapshot.Payload.SourceRecordType == nil ||
		*snapshot.Payload.SourceRecordType != "account_snapshot" ||
		snapshot.Payload.ProviderVersionRef != nil {
		t.Fatalf("snapshot identity provenance = %#v", snapshot.Payload)
	}
	payload := snapshot.Payload.Payload
	canonical, ok := payload["provider_object_json"].(string)
	if !ok {
		t.Fatalf("snapshot payload = %#v", payload)
	}
	digest := sha256.Sum256([]byte(canonical))
	if payload["provider_object_sha256"] != hex.EncodeToString(digest[:]) {
		t.Fatal("snapshot digest does not bind canonical provider object")
	}
	if snapshot.Payload.Metadata["contract"] != mercuryRecordContract ||
		snapshot.Payload.Metadata["provider_payload_sha256"] != payload["provider_object_sha256"] ||
		snapshot.Payload.Metadata["provider_object_id_sha256"] == "" ||
		snapshot.Payload.Metadata["provider_write_authority"] != false {
		t.Fatalf("persisted snapshot metadata = %#v", snapshot.Payload.Metadata)
	}

	receipt := records[1]
	if receipt.Routing.ContainerID != "api_capture_receipt" {
		t.Fatalf("receipt routing = %#v", receipt.Routing)
	}
	receiptPayload := receipt.Payload.Payload
	if receiptPayload["provider_object_json"] != body ||
		receiptPayload["provider_object_sha256"] != response.Pages[0].BodySHA256 {
		t.Fatalf("receipt payload = %#v", receiptPayload)
	}
	if receipt.Payload.Metadata["contract"] != mercuryCaptureContract ||
		receipt.Payload.Metadata["provider_response_sha256"] != response.Pages[0].BodySHA256 ||
		receipt.Payload.Metadata["provider_write_attempted"] != false {
		t.Fatalf("persisted receipt metadata = %#v", receipt.Payload.Metadata)
	}
}

func TestProjectionPreservesProviderIdentityAcrossChangedSnapshots(t *testing.T) {
	client := &mercuryClient{
		connectionID:  "mercury-primary",
		credentialRef: "mercury/test",
		role:          rolePrimaryRead,
	}
	source := mercuryProjectionSources["getRecipients"]
	first := projectionResponse("getRecipients", `{"recipients":[{"id":"recipient_1","name":"Borden"}],"page":{"nextPage":null}}`)
	second := projectionResponse("getRecipients", `{"recipients":[{"name":"Borden","id":"recipient_1"}],"page":{"nextPage":null}}`)
	changed := projectionResponse("getRecipients", `{"recipients":[{"id":"recipient_1","name":"Borden Textile"}],"page":{"nextPage":null}}`)

	firstRecords, err := projectMercuryResponse(client, source, first, time.Unix(1, 0).UTC())
	if err != nil {
		t.Fatal(err)
	}
	secondRecords, err := projectMercuryResponse(client, source, second, time.Unix(2, 0).UTC())
	if err != nil {
		t.Fatal(err)
	}
	changedRecords, err := projectMercuryResponse(client, source, changed, time.Unix(3, 0).UTC())
	if err != nil {
		t.Fatal(err)
	}
	if firstRecords[0].Payload.ExternalRecordID != secondRecords[0].Payload.ExternalRecordID {
		t.Fatal("object key order changed provider identity")
	}
	if firstRecords[0].Payload.ExternalRecordID != changedRecords[0].Payload.ExternalRecordID {
		t.Fatal("changed provider content changed provider identity")
	}
	if firstRecords[0].Payload.Payload["provider_object_sha256"] == changedRecords[0].Payload.Payload["provider_object_sha256"] {
		t.Fatal("changed provider content reused the snapshot digest")
	}
}

func TestCaptureReceiptIdentityBindsObservationOccurrence(t *testing.T) {
	client := &mercuryClient{
		connectionID:  "mercury-primary",
		credentialRef: "mercury/test",
		role:          rolePrimaryRead,
	}
	source := mercuryProjectionSources["getAccounts"]
	response := projectionResponse(
		"getAccounts",
		`{"accounts":[{"id":"acct_1"}],"page":{"nextPage":null}}`,
	)
	first, err := projectMercuryResponse(
		client,
		source,
		response,
		time.Date(2026, 7, 24, 12, 0, 0, 0, time.UTC),
	)
	if err != nil {
		t.Fatal(err)
	}
	replay, err := projectMercuryResponse(
		client,
		source,
		response,
		time.Date(2026, 7, 24, 12, 0, 0, 0, time.UTC),
	)
	if err != nil {
		t.Fatal(err)
	}
	next, err := projectMercuryResponse(
		client,
		source,
		response,
		time.Date(2026, 7, 24, 12, 5, 0, 0, time.UTC),
	)
	if err != nil {
		t.Fatal(err)
	}
	if first[1].Payload.ExternalRecordID != replay[1].Payload.ExternalRecordID {
		t.Fatal("same capture occurrence did not replay exactly")
	}
	if first[1].Payload.ExternalRecordID == next[1].Payload.ExternalRecordID {
		t.Fatal("later identical capture reused the prior occurrence identity")
	}
	if first[0].Payload.ExternalRecordID != next[0].Payload.ExternalRecordID {
		t.Fatal("unchanged provider object did not preserve provider identity")
	}
}

func TestCaptureReceiptIdentitySeparatesRequestScopes(t *testing.T) {
	client := &mercuryClient{
		connectionID:  "mercury-primary",
		credentialRef: "mercury/test",
		role:          rolePrimaryRead,
	}
	source := mercuryProjectionSources["getAccountStatements"]
	response := projectionResponse(
		"getAccountStatements",
		`{"statements":[],"page":{"nextPage":null}}`,
	)
	firstScope, err := mercuryCaptureScopeSHA256(map[string]any{"accountId": "acct_1"})
	if err != nil {
		t.Fatal(err)
	}
	secondScope, err := mercuryCaptureScopeSHA256(map[string]any{"accountId": "acct_2"})
	if err != nil {
		t.Fatal(err)
	}
	capturedAt := time.Date(2026, 7, 24, 12, 0, 0, 0, time.UTC)
	first, err := projectMercuryResponse(client, source, response, capturedAt, firstScope)
	if err != nil {
		t.Fatal(err)
	}
	second, err := projectMercuryResponse(client, source, response, capturedAt, secondScope)
	if err != nil {
		t.Fatal(err)
	}
	if first[0].Payload.ExternalRecordID == second[0].Payload.ExternalRecordID {
		t.Fatal("distinct request scopes reused one capture receipt identity")
	}
	if first[0].Routing.ThreadID == second[0].Routing.ThreadID {
		t.Fatal("distinct request scopes reused one capture receipt thread")
	}
	if _, err := projectMercuryResponse(
		client,
		source,
		response,
		capturedAt,
		strings.Repeat("z", 64),
	); err == nil || !strings.Contains(err.Error(), "capture scope SHA-256 is invalid") {
		t.Fatalf("invalid capture scope error = %v", err)
	}
}

func TestTransactionCreatesPaymentAndAttachmentRevisions(t *testing.T) {
	body := `{"transactions":[{"id":"txn_1","requestId":"request_1","createdAt":"2026-07-24T09:00:00Z","attachments":[{"id":"attachment_1","filename":"invoice.pdf"}]}],"page":{"nextPage":null}}`
	records, err := projectMercuryResponse(
		&mercuryClient{connectionID: "primary", credentialRef: "mercury/test", role: rolePrimaryRead},
		mercuryProjectionSources["listTransactions"],
		projectionResponse("listTransactions", body),
		time.Date(2026, 7, 24, 12, 0, 0, 0, time.UTC),
	)
	if err != nil {
		t.Fatal(err)
	}
	families := recordFamilies(records)
	for _, expected := range []string{
		"transaction_snapshot",
		"payment_snapshot",
		"attachment_snapshot",
		"api_capture_receipt",
	} {
		if families[expected] != 1 {
			t.Fatalf("families = %#v", families)
		}
	}
}

func TestTransactionDerivesStableIdentityForLiveAttachmentShape(t *testing.T) {
	client := &mercuryClient{connectionID: "primary", credentialRef: "mercury/test", role: rolePrimaryRead}
	body := `{"transactions":[{"id":"txn_1","createdAt":"2026-07-24T09:00:00Z","attachments":[{"attachmentType":"receipt","fileName":"invoice.pdf","url":"https://example.test/first"},{"attachmentType":"receipt","fileName":"invoice.pdf","url":"https://example.test/second"}]}],"page":{"nextPage":null}}`
	first, err := projectMercuryResponse(
		client,
		mercuryProjectionSources["listTransactions"],
		projectionResponse("listTransactions", body),
		time.Date(2026, 7, 24, 12, 0, 0, 0, time.UTC),
	)
	if err != nil {
		t.Fatal(err)
	}
	attachments := recordsForFamily(first, "attachment_snapshot")
	if len(attachments) != 2 {
		t.Fatalf("attachment revisions = %d", len(attachments))
	}
	if attachments[0].Routing.ThreadID == attachments[1].Routing.ThreadID {
		t.Fatal("duplicate live-shaped attachments reused one identity")
	}

	changedURL := strings.Replace(body, "https://example.test/first", "https://example.test/rotated", 1)
	next, err := projectMercuryResponse(
		client,
		mercuryProjectionSources["listTransactions"],
		projectionResponse("listTransactions", changedURL),
		time.Date(2026, 7, 24, 12, 5, 0, 0, time.UTC),
	)
	if err != nil {
		t.Fatal(err)
	}
	nextAttachments := recordsForFamily(next, "attachment_snapshot")
	if attachments[0].Routing.ThreadID != nextAttachments[0].Routing.ThreadID {
		t.Fatal("rotating attachment URL changed the stable attachment identity")
	}
	if attachments[0].Payload.ExternalRecordID != nextAttachments[0].Payload.ExternalRecordID {
		t.Fatal("rotating attachment URL changed the evidence identity")
	}
	if attachments[0].Payload.Payload["provider_object_sha256"] == nextAttachments[0].Payload.Payload["provider_object_sha256"] {
		t.Fatal("rotating attachment URL reused the snapshot digest")
	}
}

func TestTransactionRejectsUnidentifiableEmbeddedAttachment(t *testing.T) {
	body := `{"transactions":[{"id":"txn_1","createdAt":"2026-07-24T09:00:00Z","attachments":[{"url":"https://example.test/only"}]}],"page":{"nextPage":null}}`
	_, err := projectMercuryResponse(
		&mercuryClient{connectionID: "primary", credentialRef: "mercury/test", role: rolePrimaryRead},
		mercuryProjectionSources["listTransactions"],
		projectionResponse("listTransactions", body),
		time.Date(2026, 7, 24, 12, 0, 0, 0, time.UTC),
	)
	if err == nil || !strings.Contains(err.Error(), "omitted id, filename, and attachmentType") {
		t.Fatalf("error = %v", err)
	}
}

func TestApprovalCreatesScheduledPaymentObservationOnlyWhenScheduled(t *testing.T) {
	body := `{"requests":[{"requestId":"request_1","createdAt":"2026-07-24T09:00:00Z","scheduledSendDate":"2026-07-25"},{"requestId":"request_2","createdAt":"2026-07-24T10:00:00Z","scheduledSendDate":null}],"page":{"nextPage":null}}`
	records, err := projectMercuryResponse(
		&mercuryClient{connectionID: "primary", credentialRef: "mercury/test", role: rolePrimaryRead},
		mercuryProjectionSources["listSendMoneyApprovalRequests"],
		projectionResponse("listSendMoneyApprovalRequests", body),
		time.Date(2026, 7, 24, 12, 0, 0, 0, time.UTC),
	)
	if err != nil {
		t.Fatal(err)
	}
	families := recordFamilies(records)
	if families["approval_request_snapshot"] != 2 ||
		families["scheduled_payment_observation"] != 1 ||
		families["api_capture_receipt"] != 1 {
		t.Fatalf("families = %#v", families)
	}
}

func TestProjectionRejectsTamperAndMissingIdentity(t *testing.T) {
	client := &mercuryClient{connectionID: "primary", credentialRef: "mercury/test", role: rolePrimaryRead}
	tampered := projectionResponse("getAccounts", `{"accounts":[],"page":{"nextPage":null}}`)
	tampered.Pages[0].BodySHA256 = strings.Repeat("0", 64)
	if _, err := projectMercuryResponse(
		client,
		mercuryProjectionSources["getAccounts"],
		tampered,
		time.Now().UTC(),
	); err == nil || !strings.Contains(err.Error(), "digest mismatch") {
		t.Fatalf("tamper error = %v", err)
	}

	missingID := projectionResponse("getAccounts", `{"accounts":[{"name":"checking"}],"page":{"nextPage":null}}`)
	if _, err := projectMercuryResponse(
		client,
		mercuryProjectionSources["getAccounts"],
		missingID,
		time.Now().UTC(),
	); err == nil || !strings.Contains(err.Error(), "omitted id") {
		t.Fatalf("missing identity error = %v", err)
	}
}

func TestProjectionRejectsInconsistentCaptureEnvelope(t *testing.T) {
	client := &mercuryClient{connectionID: "primary", credentialRef: "mercury/test", role: rolePrimaryRead}
	source := mercuryProjectionSources["getAccounts"]
	body := `{"accounts":[],"page":{"nextPage":null}}`
	tests := []struct {
		name   string
		mutate func(*mercuryMethodResponse)
		match  string
	}{
		{
			name: "role",
			mutate: func(response *mercuryMethodResponse) {
				response.ConnectionRole = string(roleAPRequest)
			},
			match: "connection-role mismatch",
		},
		{
			name: "incomplete",
			mutate: func(response *mercuryMethodResponse) {
				response.Complete = false
			},
			match: "incomplete provider capture",
		},
		{
			name: "page inventory",
			mutate: func(response *mercuryMethodResponse) {
				response.PageCount = 2
			},
			match: "page inventory",
		},
		{
			name: "status",
			mutate: func(response *mercuryMethodResponse) {
				response.Pages[0].HTTPStatus = http.StatusPartialContent
			},
			match: "not HTTP 200",
		},
		{
			name: "content type",
			mutate: func(response *mercuryMethodResponse) {
				response.Pages[0].ContentType = "text/plain"
			},
			match: "not JSON",
		},
		{
			name: "attempt count",
			mutate: func(response *mercuryMethodResponse) {
				response.Pages[0].RequestAttempts = 0
			},
			match: "invalid attempt count",
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			response := projectionResponse("getAccounts", body)
			test.mutate(response)
			if _, err := projectMercuryResponse(client, source, response, time.Now().UTC()); err == nil || !strings.Contains(err.Error(), test.match) {
				t.Fatalf("error = %v", err)
			}
		})
	}
}

func TestPrimaryProjectionFetchesAllCanonicalReadFamilies(t *testing.T) {
	var lock sync.Mutex
	seen := map[string]int{}
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodGet {
			t.Fatalf("method = %s", request.Method)
		}
		lock.Lock()
		seen[request.URL.Path]++
		lock.Unlock()
		writer.Header().Set("Content-Type", "application/json")
		switch request.URL.Path {
		case "/accounts":
			_, _ = writer.Write([]byte(`{"accounts":[{"id":"acct_1","createdAt":"2026-07-20T00:00:00Z"}],"page":{"nextPage":null}}`))
		case "/credit":
			_, _ = writer.Write([]byte(`{"accounts":[{"id":"credit_1","createdAt":"2026-07-20T00:00:00Z"}],"page":{"nextPage":null}}`))
		case "/transactions":
			if request.URL.Query().Get("start") != "2026-07-21T00:00:00Z" {
				t.Fatalf("transaction start = %q", request.URL.Query().Get("start"))
			}
			_, _ = writer.Write([]byte(`{"transactions":[{"id":"txn_1","createdAt":"2026-07-22T00:00:00Z"}],"page":{"nextPage":null}}`))
		case "/recipients":
			_, _ = writer.Write([]byte(`{"recipients":[{"id":"recipient_1","name":"LA Pillow"}],"page":{"nextPage":null}}`))
		case "/request-send-money":
			_, _ = writer.Write([]byte(`{"requests":[{"requestId":"request_1","createdAt":"2026-07-22T01:00:00Z"}],"page":{"nextPage":null}}`))
		case "/account/acct_1/statements":
			if request.URL.Query().Get("start") != "2026-07-21" {
				t.Fatalf("statement start = %q", request.URL.Query().Get("start"))
			}
			_, _ = writer.Write([]byte(`{"statements":[{"id":"statement_1","endDate":"2026-07-22T00:00:00Z"}],"page":{"nextPage":null}}`))
		default:
			t.Fatalf("unexpected path %s", request.URL.Path)
		}
	}))
	defer server.Close()

	records, cursor, err := fetchMercuryProjection(
		context.Background(),
		testMercuryClient(server, rolePrimaryRead),
		time.Date(2026, 7, 21, 0, 0, 0, 0, time.UTC),
		time.Date(2026, 7, 23, 0, 0, 0, 0, time.UTC),
	)
	if err != nil {
		t.Fatal(err)
	}
	if cursor.IsZero() {
		t.Fatal("projection cursor did not advance")
	}
	for _, path := range []string{
		"/accounts",
		"/credit",
		"/transactions",
		"/recipients",
		"/request-send-money",
		"/account/acct_1/statements",
	} {
		if seen[path] != 1 {
			t.Fatalf("seen = %#v", seen)
		}
	}
	if len(records) != 12 {
		t.Fatalf("records = %d, want six revisions and six receipts", len(records))
	}
}

func TestMonitorRereadsThirtyDaysOfTransactionsWhenItStarts(t *testing.T) {
	starts := make(chan string, 1)
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		switch request.URL.Path {
		case "/accounts", "/credit":
			_, _ = writer.Write([]byte(`{"accounts":[],"page":{"nextPage":null}}`))
		case "/transactions":
			starts <- request.URL.Query().Get("start")
			_, _ = writer.Write([]byte(`{"transactions":[],"page":{"nextPage":null}}`))
		case "/recipients":
			_, _ = writer.Write([]byte(`{"recipients":[],"page":{"nextPage":null}}`))
		case "/request-send-money":
			_, _ = writer.Write([]byte(`{"requests":[],"page":{"nextPage":null}}`))
		default:
			t.Errorf("unexpected path %s", request.URL.Path)
		}
	}))
	defer server.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	want := time.Now().UTC().AddDate(0, 0, -30)
	// The first poll ends the monitor, so it reads once and stops.
	err := mercuryMonitor(
		nexadapter.AdapterContext[*mercuryClient]{
			Context:      ctx,
			ConnectionID: "primary",
			Client:       testMercuryClient(server, rolePrimaryRead),
		},
		func(any) { cancel() },
	)
	if err != nil {
		t.Fatal(err)
	}
	start, err := time.Parse(time.RFC3339, <-starts)
	if err != nil {
		t.Fatal(err)
	}
	if start.Before(want.Add(-time.Minute)) || start.After(want.Add(time.Minute)) {
		t.Fatalf("transaction start = %s, want about %s", start, want)
	}
}

func TestAPProjectionCannotEscapeAPReadFamilies(t *testing.T) {
	var paths []string
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		paths = append(paths, request.URL.Path)
		writer.Header().Set("Content-Type", "application/json")
		switch request.URL.Path {
		case "/recipients":
			_, _ = writer.Write([]byte(`{"recipients":[],"page":{"nextPage":null}}`))
		case "/request-send-money":
			_, _ = writer.Write([]byte(`{"requests":[],"page":{"nextPage":null}}`))
		default:
			t.Fatalf("AP projection escaped to %s", request.URL.Path)
		}
	}))
	defer server.Close()
	records, _, err := fetchMercuryProjection(
		context.Background(),
		testMercuryClient(server, roleAPRequest),
		time.Date(2026, 7, 21, 0, 0, 0, 0, time.UTC),
		time.Time{},
	)
	if err != nil {
		t.Fatal(err)
	}
	if len(paths) != 2 || len(records) != 2 {
		t.Fatalf("paths=%v records=%d", paths, len(records))
	}
	for _, record := range records {
		if record.Routing.ContainerID != "api_capture_receipt" {
			t.Fatalf("unexpected AP record family %s", record.Routing.ContainerID)
		}
	}
}

func TestBackfillEmitsProjectionRecords(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		switch request.URL.Path {
		case "/recipients":
			_, _ = writer.Write([]byte(`{"recipients":[],"page":{"nextPage":null}}`))
		case "/request-send-money":
			_, _ = writer.Write([]byte(`{"requests":[],"page":{"nextPage":null}}`))
		default:
			t.Fatalf("unexpected path %s", request.URL.Path)
		}
	}))
	defer server.Close()
	emitted := []nexadapter.AdapterInboundRecord{}
	err := mercuryBackfill(
		nexadapter.AdapterContext[*mercuryClient]{
			Context:      context.Background(),
			ConnectionID: "ap",
			Client:       testMercuryClient(server, roleAPRequest),
		},
		nexadapter.BackfillWindow{
			Since: time.Date(2026, 7, 21, 0, 0, 0, 0, time.UTC),
			To:    time.Date(2026, 7, 23, 0, 0, 0, 0, time.UTC),
		},
		func(record any) {
			emitted = append(emitted, record.(nexadapter.AdapterInboundRecord))
		},
	)
	if err != nil {
		t.Fatal(err)
	}
	if len(emitted) != 2 {
		t.Fatalf("emitted = %d, want two capture receipts", len(emitted))
	}
}

func TestStatementDateWindowsStayWithinMercuryLimit(t *testing.T) {
	windows := mercuryStatementDateWindows(
		time.Date(2024, 1, 15, 19, 0, 0, 0, time.UTC),
		time.Date(2024, 8, 3, 23, 59, 0, 0, time.UTC),
	)
	want := []mercuryDateWindow{
		{
			Start: time.Date(2024, 1, 15, 0, 0, 0, 0, time.UTC),
			End:   time.Date(2024, 4, 14, 0, 0, 0, 0, time.UTC),
		},
		{
			Start: time.Date(2024, 4, 15, 0, 0, 0, 0, time.UTC),
			End:   time.Date(2024, 7, 14, 0, 0, 0, 0, time.UTC),
		},
		{
			Start: time.Date(2024, 7, 15, 0, 0, 0, 0, time.UTC),
			End:   time.Date(2024, 8, 3, 0, 0, 0, 0, time.UTC),
		},
	}
	if !reflect.DeepEqual(windows, want) {
		t.Fatalf("windows = %#v, want %#v", windows, want)
	}
}

func TestExecutableBackfillEmitsJSONLThroughRuntimeContext(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		switch request.URL.Path {
		case "/accounts":
			_, _ = writer.Write([]byte(`{"accounts":[{"id":"acct_1","createdAt":"2026-07-20T00:00:00Z"}],"page":{"nextPage":null}}`))
		case "/credit":
			_, _ = writer.Write([]byte(`{"accounts":[{"id":"credit_1","createdAt":"2026-07-20T00:00:00Z"}],"page":{"nextPage":null}}`))
		case "/transactions":
			if got := request.URL.Query().Get("start"); got != "2026-07-21T00:00:00Z" {
				t.Fatalf("transaction start = %q", got)
			}
			if got := request.URL.Query().Get("end"); got != "2026-07-23T12:34:56Z" {
				t.Fatalf("transaction end = %q", got)
			}
			_, _ = writer.Write([]byte(`{"transactions":[{"id":"txn_1","createdAt":"2026-07-22T00:00:00Z"}],"page":{"nextPage":null}}`))
		case "/recipients":
			_, _ = writer.Write([]byte(`{"recipients":[{"id":"recipient_1","name":"Borden"}],"page":{"nextPage":null}}`))
		case "/request-send-money":
			_, _ = writer.Write([]byte(`{"requests":[{"requestId":"request_1","createdAt":"2026-07-22T01:00:00Z"}],"page":{"nextPage":null}}`))
		case "/account/acct_1/statements":
			if got := request.URL.Query().Get("start"); got != "2026-07-21" {
				t.Fatalf("statement start = %q", got)
			}
			if got := request.URL.Query().Get("end"); got != "2026-07-23" {
				t.Fatalf("statement end = %q", got)
			}
			_, _ = writer.Write([]byte(`{"statements":[{"id":"statement_1","endDate":"2026-07-22T00:00:00Z"}],"page":{"nextPage":null}}`))
		default:
			t.Fatalf("unexpected path %s", request.URL.Path)
		}
	}))
	defer server.Close()

	runtimeContext := map[string]any{
		"version":       1,
		"platform":      platformID,
		"connection_id": "primary",
		"config": map[string]any{
			"connection_role": string(rolePrimaryRead),
			"base_url":        server.URL,
		},
		"credential": map[string]any{
			"value":   "test-token-value",
			"ref":     "mercury/test",
			"service": "mercury",
			"account": "test",
		},
	}
	runtimeRaw, err := json.Marshal(runtimeContext)
	if err != nil {
		t.Fatal(err)
	}
	contextPath := filepath.Join(t.TempDir(), "runtime-context.json")
	if err := os.WriteFile(contextPath, runtimeRaw, 0o600); err != nil {
		t.Fatal(err)
	}

	command := exec.Command(
		"go", "run", ".", "records.backfill",
		"--connection", "primary",
		"--since", "2026-07-21T00:00:00Z",
		"--to", "2026-07-23T12:34:56Z",
	)
	command.Env = append(
		os.Environ(),
		"NEXUS_ADAPTER_CONTEXT_PATH="+contextPath,
		"NEXUS_ADAPTER_TEST_MODE=1",
	)
	var stderr bytes.Buffer
	command.Stderr = &stderr
	output, err := command.Output()
	if err != nil {
		t.Fatalf("executable backfill: %v\n%s", err, stderr.String())
	}
	scanner := bufio.NewScanner(bytes.NewReader(output))
	count := 0
	for scanner.Scan() {
		var record nexadapter.AdapterInboundRecord
		if err := json.Unmarshal(scanner.Bytes(), &record); err != nil {
			t.Fatalf("decode record %d: %v", count+1, err)
		}
		if record.Operation != "record.ingest" {
			t.Fatalf("operation = %q", record.Operation)
		}
		count++
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
	if count != 12 {
		t.Fatalf("record count = %d, want 12", count)
	}
}

func projectionResponse(operationID string, body string) *mercuryMethodResponse {
	digest := sha256.Sum256([]byte(body))
	return &mercuryMethodResponse{
		ProviderOperationID: operationID,
		ConnectionRole:      string(rolePrimaryRead),
		Pages: []mercuryMethodPage{
			{
				HTTPStatus:      http.StatusOK,
				ContentType:     "application/json",
				BodyEncoding:    "utf8_json",
				Body:            body,
				BodySHA256:      hex.EncodeToString(digest[:]),
				RequestAttempts: 1,
			},
		},
		PageCount:              1,
		Complete:               true,
		ProviderCalls:          1,
		ProviderWriteAttempted: false,
	}
}

func recordFamilies(records []nexadapter.AdapterInboundRecord) map[string]int {
	result := map[string]int{}
	for _, record := range records {
		result[record.Routing.ContainerID]++
	}
	return result
}

func recordsForFamily(
	records []nexadapter.AdapterInboundRecord,
	family string,
) []nexadapter.AdapterInboundRecord {
	result := []nexadapter.AdapterInboundRecord{}
	for _, record := range records {
		if record.Routing.ContainerID == family {
			result = append(result, record)
		}
	}
	return result
}

func TestProjectionRecordsContainNoExpandedAuthority(t *testing.T) {
	body := `{"accounts":[{"id":"acct_1"}],"page":{"nextPage":null}}`
	records, err := projectMercuryResponse(
		&mercuryClient{connectionID: "primary", credentialRef: "mercury/test", role: rolePrimaryRead},
		mercuryProjectionSources["getAccounts"],
		projectionResponse("getAccounts", body),
		time.Now().UTC(),
	)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(records)
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{
		`"provider_write_authority":true`,
		`"journal_authority":true`,
		`"payment_authority":true`,
		`"tax_authority":true`,
		`"distribution_authority":true`,
		`"cutover_authority":true`,
	} {
		if strings.Contains(string(raw), forbidden) {
			t.Fatalf("expanded authority %s", forbidden)
		}
	}
}

func TestSignedQueriesBelongToExactPageOnly(t *testing.T) {
	client := &mercuryClient{connectionID: "mercury-primary", credentialRef: "mercury/test", role: rolePrimaryRead}
	read := func(path, signature string, tick int64) []nexadapter.AdapterInboundRecord {
		body := `{"recipients":[{"id":"r","amount":12.50,"attachments":[{"fileName":"receipt","url":"https://example.test/` + path + `?X-Amz-Signature=` + signature + `"}]}]}`
		records, err := projectMercuryResponse(client, mercuryProjectionSources["getRecipients"], projectionResponse("getRecipients", body), time.Unix(tick, 0).UTC())
		if err != nil {
			t.Fatal(err)
		}
		if len(records) != 3 || records[2].Payload.Metadata["provider_response_body"] != body || records[2].Payload.Metadata["provider_response_sha256"] != sha256Hex([]byte(body)) {
			t.Fatal("lost exact page evidence")
		}
		if !strings.Contains(records[0].Payload.Metadata["provider_payload_canonical_json"].(string), "12.50") {
			t.Fatal("provider number lexeme lost")
		}
		return records
	}
	a, b, c := read("a", "first", 1), read("a", "second", 2), read("b", "second", 3)
	for i := 0; i < 2; i++ {
		if a[i].Payload.ExternalRecordID != b[i].Payload.ExternalRecordID || a[i].Payload.Metadata["provider_payload_sha256"] != b[i].Payload.Metadata["provider_payload_sha256"] {
			t.Fatal("rotation changed object")
		}
		if b[i].Payload.Metadata["provider_payload_sha256"] == c[i].Payload.Metadata["provider_payload_sha256"] {
			t.Fatal("changed file path ignored")
		}
		if a[i].Payload.Metadata["captured_at"] == b[i].Payload.Metadata["captured_at"] {
			t.Fatal("new evidence lost capture time")
		}
	}
	if a[2].Payload.ExternalRecordID == b[2].Payload.ExternalRecordID {
		t.Fatal("page receipt collapsed")
	}
}
