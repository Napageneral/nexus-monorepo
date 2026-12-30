package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestCaptureShopifyPaymentsPagePreservesExactRowsAndPagination(t *testing.T) {
	t.Cleanup(resetShopifyGlobals)
	var queries []string
	var server *httptest.Server
	server = httptest.NewTLSServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.URL.Path != "/admin/api/2026-01/shopify_payments/balance/transactions.json" {
			http.NotFound(response, request)
			return
		}
		if request.Header.Get("X-Shopify-Access-Token") != "token" {
			http.Error(response, "missing token", http.StatusUnauthorized)
			return
		}
		queries = append(queries, request.URL.RawQuery)
		if request.URL.Query().Get("page_info") == "next-page" {
			_, _ = response.Write([]byte(`{"transactions":[{"id":"txn-2","processed_at":"2026-07-22T11:00:00Z","amount":"4.00","fee":"-0.10","net":"3.90"}]}`))
			return
		}
		next := server.URL + "/admin/api/2026-01/shopify_payments/balance/transactions.json?page_info=next-page&limit=250"
		response.Header().Set("Link", "<"+next+">; rel=\"next\"")
		_, _ = response.Write([]byte(`{"transactions":[{"id":900719925474099312345,"processed_at":"2026-07-22T10:00:00Z","amount":"10.00","fee":"-0.30","net":"9.70"}]}`))
	}))
	defer server.Close()
	shopifyHTTPClient = server.Client()
	state := &shopifyState{
		ConnectionID: "shopify-primary",
		ShopDomain:   strings.TrimPrefix(server.URL, "https://"),
		ClientID:     "client",
		ClientSecret: "secret",
		APIVersion:   "2026-01",
	}
	tokenCache = &shopifyTokenCache{
		ShopDomain: state.ShopDomain, ClientID: state.ClientID, ClientSecret: state.ClientSecret,
		AccessToken: "token", ExpiresAt: time.Now().Add(time.Hour),
	}
	spec := shopifyPaymentsPageRequest{
		Family: "finance.transactions", ContainerID: "balance_transaction",
		Path: "/shopify_payments/balance/transactions.json", ResponseField: "transactions",
		ProviderCursorParam: "since_id",
		TimestampKeys:       []string{"processed_at", "payout_date"},
	}
	since := time.Date(2026, 7, 20, 0, 0, 0, 0, time.UTC)
	through := time.Date(2026, 7, 22, 12, 0, 0, 0, time.UTC)
	records, next, complete, err := captureShopifyPaymentsPage(context.Background(), state, spec, since, through, "900719925474099300000", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 1 || next == "" || complete {
		t.Fatalf("first page records=%d next=%q complete=%v", len(records), next, complete)
	}
	if !strings.Contains(queries[0], "since_id=900719925474099300000") || !strings.Contains(queries[0], "limit=250") {
		t.Fatalf("first query = %q", queries[0])
	}
	if strings.Contains(queries[0], "payout_date") {
		t.Fatalf("finance query used an unsupported date cursor: %q", queries[0])
	}
	payload := records[0].Payload.Payload
	if payload["provider_object_json"] != `{"id":900719925474099312345,"processed_at":"2026-07-22T10:00:00Z","amount":"10.00","fee":"-0.30","net":"9.70"}` {
		t.Fatalf("provider object lost exact bytes: %#v", payload)
	}
	metadata, _ := records[0].Payload.Metadata["provider_ids"].(map[string]any)
	if metadata["provider_id"] != "900719925474099312345" {
		t.Fatalf("large provider id lost precision: %#v", metadata)
	}

	records, next, complete, err = captureShopifyPaymentsPage(context.Background(), state, spec, since, through, "900719925474099300000", next)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 1 || next != "" || !complete {
		t.Fatalf("last page records=%d next=%q complete=%v", len(records), next, complete)
	}
	if queries[1] != "page_info=next-page&limit=250" {
		t.Fatalf("pagination URL drifted: %q", queries[1])
	}
}

type paymentsErrorBody struct {
	reader io.Reader
	read   bool
	closed bool
}

func (b *paymentsErrorBody) Read(p []byte) (int, error) {
	b.read = true
	return b.reader.Read(p)
}

func (b *paymentsErrorBody) Close() error {
	b.closed = true
	return nil
}

func TestCaptureShopifyPaymentsPageSkipsHTTPErrorBodies(t *testing.T) {
	const privateBody = "private-customer@example.invalid\nX-Shopify-Access-Token: private-token"
	lease := shopifySourceLease{
		RequestSince: "2026-07-20T00:00:00Z", WindowThrough: "2026-07-22T12:00:00Z",
		ProviderCursor: "900719925474099300000",
	}
	for _, tc := range []struct {
		family string
		status int
	}{
		{"finance.transactions", http.StatusForbidden},
		{"disputes.delta", http.StatusInternalServerError},
		{"payouts.delta", http.StatusTooManyRequests},
	} {
		t.Run(tc.family, func(t *testing.T) {
			body := &paymentsErrorBody{reader: strings.NewReader(privateBody)}
			state := projectionFixture(t, func(*http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode: tc.status,
					Header:     http.Header{"Link": {`<https://shop.invalid/next?page_info=private>; rel="next"`}},
					Body:       body,
				}, nil
			})
			records, next, complete, err := captureShopifySource(context.Background(), state, shopifySourceFamilySpec{Name: tc.family}, lease)
			want := fmt.Sprintf("Shopify %s request failed (%d)", tc.family, tc.status)
			if err == nil || err.Error() != want {
				t.Errorf("got error %v, want %q", err, want)
			}
			if body.read || !body.closed {
				t.Errorf("error body read=%v closed=%v, want unread and closed", body.read, body.closed)
			}
			if len(records) != 0 || next != "" || complete {
				t.Errorf("failed page returned records=%d next=%q complete=%v", len(records), next, complete)
			}
		})
	}
}

func TestCaptureShopifyPaymentsPageRejectsOversizedSuccessBody(t *testing.T) {
	const page = `{"transactions":[]}`
	body := page + strings.Repeat(" ", maxResponseBodyBytes+1-len(page))
	state := projectionFixture(t, func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
	})
	spec := shopifyPaymentsPageRequest{
		Family: "finance.transactions", Path: "/shopify_payments/balance/transactions.json",
		ResponseField: "transactions", ProviderCursorParam: "since_id",
	}
	records, next, complete, err := captureShopifyPaymentsPage(context.Background(), state, spec, time.Time{}, time.Time{}, "1", "")
	want := fmt.Sprintf("Shopify input exceeds %d bytes", maxResponseBodyBytes)
	if err == nil || err.Error() != want || len(records) != 0 || next != "" || complete {
		t.Fatalf("oversized page returned records=%d next=%q complete=%v err=%v", len(records), next, complete, err)
	}
}

func TestCaptureShopifyPaymentsPageEnvelope(t *testing.T) {
	const rawRow = `{ "id" : 900719925474099312345, "amount": "10.00" }`
	const nextURL = "https://shop.invalid/next?page_info=a%2Bb%3D"
	lease := shopifySourceLease{
		RequestSince: "2026-07-20T00:00:00Z", WindowThrough: "2026-07-22T12:00:00Z",
		ProviderCursor: "900719925474099300000",
	}
	for _, family := range []struct{ name, field string }{
		{"finance.transactions", "transactions"},
		{"disputes.delta", "disputes"},
		{"payouts.delta", "payouts"},
	} {
		prefix := `{"` + family.field + `":`
		for _, tc := range []struct {
			name     string
			body     string
			wantErr  bool
			wantRows int
		}{
			{"missing", `{"other":[]}`, true, 0},
			{"null", prefix + `null}`, true, 0},
			{"object", prefix + `{}}`, true, 0},
			{"scalar", prefix + `42}`, true, 0},
			{"null row", prefix + `[` + rawRow + `,null]}`, true, 0},
			{"errors", prefix + `[],"errors":"denied"}`, true, 0},
			{"null errors", prefix + `[` + rawRow + `],"errors":null}`, true, 0},
			{"second value", prefix + `[]} {}`, true, 0},
			{"trailing garbage", prefix + `[]} garbage`, true, 0},
			{"empty", prefix + `[]}`, false, 0},
			{"populated", prefix + `[` + rawRow + `]}` + "\n", false, 1},
		} {
			for _, link := range []string{"", nextURL} {
				name := family.field + "/" + tc.name
				if link != "" {
					name += "/with next"
				}
				t.Run(name, func(t *testing.T) {
					state := projectionFixture(t, func(*http.Request) (*http.Response, error) {
						header := make(http.Header)
						if link != "" {
							header.Set("Link", "<"+link+`>; rel="next"`)
						}
						return &http.Response{StatusCode: http.StatusOK, Header: header, Body: io.NopCloser(strings.NewReader(tc.body))}, nil
					})
					state.ConnectionID = "shopify-primary"
					records, next, complete, err := captureShopifySource(context.Background(), state, shopifySourceFamilySpec{Name: family.name}, lease)
					if tc.wantErr {
						if err == nil || len(records) != 0 || next != "" || complete {
							t.Fatalf("invalid page returned records=%d next=%q complete=%v err=%v", len(records), next, complete, err)
						}
						return
					}
					if err != nil || len(records) != tc.wantRows || next != link || complete != (link == "") {
						t.Fatalf("valid page returned records=%d next=%q complete=%v err=%v", len(records), next, complete, err)
					}
					if tc.wantRows > 0 {
						payload := records[0].Payload
						ids, _ := payload.Metadata["provider_ids"].(map[string]any)
						if payload.Payload["provider_object_json"] != rawRow || ids["provider_id"] != "900719925474099312345" {
							t.Fatalf("row or ID changed: row=%v ids=%v", payload.Payload["provider_object_json"], ids)
						}
					}
				})
			}
		}
	}
}

func TestCaptureShopifyPaymentsPageRejectsOversizedProviderPage(t *testing.T) {
	t.Cleanup(resetShopifyGlobals)
	server := httptest.NewTLSServer(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
		_, _ = response.Write([]byte(`{"transactions":[` + strings.Repeat(`{},`, shopifyPaymentsPageSize) + `{}` + `]}`))
	}))
	defer server.Close()
	shopifyHTTPClient = server.Client()
	state := &shopifyState{
		ConnectionID: "shopify-primary",
		ShopDomain:   strings.TrimPrefix(server.URL, "https://"),
		ClientID:     "client",
		ClientSecret: "secret",
		APIVersion:   "2026-01",
	}
	tokenCache = &shopifyTokenCache{
		ShopDomain: state.ShopDomain, ClientID: state.ClientID, ClientSecret: state.ClientSecret,
		AccessToken: "token", ExpiresAt: time.Now().Add(time.Hour),
	}
	_, _, _, err := captureShopifyPaymentsPage(
		context.Background(),
		state,
		shopifyPaymentsPageRequest{
			Family: "finance.transactions", ContainerID: "balance_transaction",
			Path: "/shopify_payments/balance/transactions.json", ResponseField: "transactions",
			ProviderCursorParam: "since_id",
			TimestampKeys:       []string{"processed_at", "payout_date"},
		},
		time.Date(2026, 7, 20, 0, 0, 0, 0, time.UTC),
		time.Date(2026, 7, 22, 12, 0, 0, 0, time.UTC),
		"900719925474099300000",
		"",
	)
	if err == nil || !strings.Contains(err.Error(), "exceeded the 250-row provider page") {
		t.Fatalf("oversized provider page error = %v", err)
	}
}

func TestBuildShopifyPaymentsRecordRejectsMissingProviderID(t *testing.T) {
	_, err := buildShopifyPaymentsRecord(
		&shopifyState{ConnectionID: "shopify-primary", ShopDomain: "moon.myshopify.com"},
		shopifyPaymentsPageRequest{Family: "disputes.delta", ContainerID: "dispute"},
		json.RawMessage(`{"initiated_at":"2026-07-22T10:00:00Z"}`),
		shopifySourceRequest{},
	)
	if err == nil {
		t.Fatal("payments record without id was accepted")
	}
}
