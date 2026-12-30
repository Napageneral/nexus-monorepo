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

	nexadapter "github.com/nexus-project/adapter-sdk-go"
)

func TestGraphQLSourceFamiliesCaptureExactlyOneProviderPage(t *testing.T) {
	tests := []struct {
		name     string
		response string
		capture  func(context.Context, *shopifyState, time.Time, time.Time, string) ([]nexadapter.AdapterInboundRecord, string, bool, error)
	}{
		{
			name:     "products",
			response: `{"data":{"products":{"edges":[{"cursor":"p1","node":{"id":"gid://shopify/Product/1","title":"MoonSpoon","handle":"moonspoon","updatedAt":"2026-07-22T11:00:00Z","tags":[],"status":"ACTIVE","vendor":"MoonSleep","productType":"Pillow"}}],"pageInfo":{"hasNextPage":true,"endCursor":"product-next"}}}}`,
			capture:  captureProductsForTest,
		},
		{
			name:     "catalog",
			response: `{"data":{"collections":{"edges":[{"cursor":"c1","node":{"id":"gid://shopify/Collection/1","title":"Pillows","handle":"pillows","updatedAt":"2026-07-22T11:00:00Z","templateSuffix":"","productsCount":{"count":1},"ruleSet":null}}],"pageInfo":{"hasNextPage":true,"endCursor":"catalog-next"}}}}`,
			capture:  captureCollectionsForTest,
		},
		{
			name:     "fulfillment",
			response: `{"data":{"fulfillmentOrders":{"edges":[{"cursor":"f1","node":{"id":"gid://shopify/FulfillmentOrder/1","updatedAt":"2026-07-22T11:00:00Z","status":"OPEN","requestStatus":"UNSUBMITTED","fulfillAt":"","orderName":"#1001","orderId":"gid://shopify/Order/1"}}],"pageInfo":{"hasNextPage":true,"endCursor":"fulfillment-next"}}}}`,
			capture:  captureFulfillmentsForTest,
		},
		{
			name:     "marketing",
			response: `{"data":{"marketingActivities":{"edges":[{"cursor":"m1","node":{"id":"gid://shopify/MarketingActivity/1","title":"Launch","status":"ACTIVE","updatedAt":"2026-07-22T11:00:00Z","marketingChannel":"SOCIAL","tactic":"RETARGETING"}}],"pageInfo":{"hasNextPage":true,"endCursor":"marketing-next"}}}}`,
			capture:  captureMarketingForTest,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Cleanup(resetShopifyGlobals)
			requests := 0
			server := httptest.NewTLSServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
				switch request.URL.Path {
				case "/admin/oauth/access_token":
					_, _ = response.Write([]byte(`{"access_token":"token"}`))
				case "/admin/api/2026-01/graphql.json":
					requests++
					_, _ = response.Write([]byte(test.response))
				default:
					http.NotFound(response, request)
				}
			}))
			defer server.Close()
			shopifyHTTPClient = server.Client()
			state := &shopifyState{ConnectionID: "shopify-primary-" + test.name, ShopDomain: strings.TrimPrefix(server.URL, "https://"), ClientID: "client-" + test.name, ClientSecret: "secret", APIVersion: "2026-01"}
			records, next, complete, err := test.capture(context.Background(), state, time.Date(2026, 7, 22, 10, 0, 0, 0, time.UTC), time.Date(2026, 7, 22, 12, 0, 0, 0, time.UTC), "")
			if err != nil {
				t.Fatal(err)
			}
			if requests != 1 || len(records) != 1 || next == "" || complete {
				t.Fatalf("requests=%d records=%d next=%q complete=%v", requests, len(records), next, complete)
			}
			if _, present := records[0].Payload.Metadata["raw_provider_payload"]; present {
				t.Fatal("provider object leaked into Nex metadata")
			}
			if asStringForTest(records[0].Payload.Payload["provider_object_json"]) == "" {
				t.Fatal("exact provider object is missing from record payload")
			}
		})
	}
}

func TestGraphQLSourceWindow(t *testing.T) {
	since := time.Date(2026, 7, 22, 10, 0, 0, 0, time.UTC)
	through := since.Add(2 * time.Hour)
	for _, family := range []struct {
		field, resource string
		capture         func(context.Context, *shopifyState, time.Time, time.Time, string) ([]nexadapter.AdapterInboundRecord, string, bool, error)
	}{
		{"products", "Product", captureShopifyProductsPage},
		{"collections", "Collection", captureShopifyCollectionsPage},
		{"fulfillmentOrders", "FulfillmentOrder", captureShopifyFulfillmentsPage},
		{"marketingActivities", "MarketingActivity", captureShopifyMarketingPage},
	} {
		t.Run(family.field, func(t *testing.T) {
			edge := func(id int, updated time.Time) string {
				return fmt.Sprintf(`{"node":{"id":"gid://shopify/%s/%d","updatedAt":%q}}`, family.resource, id, updated.Format(time.RFC3339Nano))
			}
			capture := func(t *testing.T, hasNext bool, edges ...string) ([]nexadapter.AdapterInboundRecord, string, bool, error) {
				t.Helper()
				body := fmt.Sprintf(`{"data":{%q:{"edges":[%s],"pageInfo":{"hasNextPage":%t,"endCursor":"next"}}}}`, family.field, strings.Join(edges, ","), hasNext)
				state := projectionFixture(t, func(*http.Request) (*http.Response, error) {
					return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
				})
				state.ConnectionID = "shopify-primary"
				return family.capture(context.Background(), state, since, through, "previous")
			}

			valid := edge(1, since.Add(time.Hour))
			for _, malformed := range []struct{ name, edge string }{
				{"null edge", `null`},
				{"missing node", `{}`},
				{"null node", `{"node":null}`},
				{"empty node", `{"node":{}}`},
				{"missing id", `{"node":{"updatedAt":"2026-07-22T11:00:00Z"}}`},
				{"blank id outside window", `{"node":{"id":"  ","updatedAt":"2026-07-22T09:00:00Z"}}`},
				{"missing updatedAt", fmt.Sprintf(`{"node":{"id":"gid://shopify/%s/2"}}`, family.resource)},
				{"invalid updatedAt", fmt.Sprintf(`{"node":{"id":"gid://shopify/%s/2","updatedAt":"bad"}}`, family.resource)},
			} {
				for _, hasNext := range []bool{false, true} {
					t.Run(fmt.Sprintf("%s/hasNextPage=%t", malformed.name, hasNext), func(t *testing.T) {
						records, next, complete, err := capture(t, hasNext, valid, malformed.edge)
						if err == nil || len(records) != 0 || next != "" || complete {
							t.Fatalf("malformed page returned records=%d next=%q complete=%v err=%v", len(records), next, complete, err)
						}
					})
				}
			}

			atSince, atThrough, afterThrough := edge(1, since), edge(2, through), edge(3, through.Add(time.Millisecond))
			t.Run("boundaries", func(t *testing.T) {
				records, next, complete, err := capture(t, false, atSince, atThrough, afterThrough)
				if err != nil || len(records) != 1 || next != "" || !complete {
					t.Fatalf("records=%d next=%q complete=%v err=%v", len(records), next, complete, err)
				}
				if got := records[0].Payload.Timestamp; got != through.UnixMilli() {
					t.Fatalf("timestamp=%d, want through=%d", got, through.UnixMilli())
				}
			})
			t.Run("all filtered", func(t *testing.T) {
				records, next, complete, err := capture(t, true, atSince, afterThrough)
				if err != nil || len(records) != 0 || next != "next" || complete {
					t.Fatalf("records=%d next=%q complete=%v err=%v", len(records), next, complete, err)
				}
			})
		})
	}
}

func asStringForTest(value any) string {
	result, _ := value.(string)
	return result
}

func captureProductsForTest(ctx context.Context, state *shopifyState, since, through time.Time, after string) ([]nexadapter.AdapterInboundRecord, string, bool, error) {
	return captureShopifyProductsPage(ctx, state, since, through, after)
}

func captureCollectionsForTest(ctx context.Context, state *shopifyState, since, through time.Time, after string) ([]nexadapter.AdapterInboundRecord, string, bool, error) {
	return captureShopifyCollectionsPage(ctx, state, since, through, after)
}

func captureFulfillmentsForTest(ctx context.Context, state *shopifyState, since, through time.Time, after string) ([]nexadapter.AdapterInboundRecord, string, bool, error) {
	return captureShopifyFulfillmentsPage(ctx, state, since, through, after)
}

func captureMarketingForTest(ctx context.Context, state *shopifyState, since, through time.Time, after string) ([]nexadapter.AdapterInboundRecord, string, bool, error) {
	return captureShopifyMarketingPage(ctx, state, since, through, after)
}

func TestDiscountSourceCursorTraversesCodeThenAutomaticOnePageAtATime(t *testing.T) {
	t.Cleanup(resetShopifyGlobals)
	requests := 0
	server := httptest.NewTLSServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/admin/oauth/access_token":
			_, _ = response.Write([]byte(`{"access_token":"token"}`))
		case "/admin/api/2026-01/graphql.json":
			requests++
			var payload struct {
				Query string `json:"query"`
			}
			_ = json.NewDecoder(request.Body).Decode(&payload)
			if strings.Contains(payload.Query, "SourceCodeDiscounts") {
				_, _ = response.Write([]byte(`{"data":{"codeDiscountNodes":{"edges":[{"cursor":"d1","node":{"id":"gid://shopify/DiscountCodeNode/900719925474099312345","events":{"edges":[]},"codeDiscount":{"__typename":"DiscountCodeBasic","title":"SAVE","status":"ACTIVE","startsAt":"2026-07-22T10:00:00Z","endsAt":null,"updatedAt":"2026-07-22T11:00:00Z"}}}],"pageInfo":{"hasNextPage":false,"endCursor":"d1"}}}}`))
				return
			}
			_, _ = response.Write([]byte(`{"data":{"automaticDiscountNodes":{"edges":[],"pageInfo":{"hasNextPage":false,"endCursor":null}}}}`))
		}
	}))
	defer server.Close()
	shopifyHTTPClient = server.Client()
	state := &shopifyState{ConnectionID: "shopify-primary-discounts", ShopDomain: strings.TrimPrefix(server.URL, "https://"), ClientID: "client-discounts", ClientSecret: "secret", APIVersion: "2026-01"}
	since := time.Date(2026, 7, 22, 10, 0, 0, 0, time.UTC)
	through := time.Date(2026, 7, 22, 12, 0, 0, 0, time.UTC)
	records, next, complete, err := captureShopifyDiscountsPage(context.Background(), state, since, through, "")
	if err != nil {
		t.Fatal(err)
	}
	if requests != 1 || len(records) != 1 || next != formatDiscountSourceCursor("automatic", "") || complete {
		t.Fatalf("code page requests=%d records=%d next=%q complete=%v", requests, len(records), next, complete)
	}
	providerJSON, _ := records[0].Payload.Payload["provider_object_json"].(string)
	if !strings.Contains(providerJSON, `"id":"gid://shopify/DiscountCodeNode/900719925474099312345"`) {
		t.Fatalf("exact discount object missing: %q", providerJSON)
	}
	records, next, complete, err = captureShopifyDiscountsPage(context.Background(), state, since, through, next)
	if err != nil {
		t.Fatal(err)
	}
	if requests != 2 || len(records) != 0 || next != "" || !complete {
		t.Fatalf("automatic page requests=%d records=%d next=%q complete=%v", requests, len(records), next, complete)
	}
}

func TestDiscountSourceWindow(t *testing.T) {
	since := time.Date(2026, 7, 22, 10, 0, 0, 0, time.UTC)
	through := since.Add(2 * time.Hour)
	for _, stream := range []string{"code", "automatic"} {
		t.Run(stream, func(t *testing.T) {
			field := stream + "Discount"
			edge := func(id, updatedAt, eventAt string) string {
				return fmt.Sprintf(`{"node":{"id":%q,%q:{"updatedAt":%q},"events":{"edges":[{"node":{"createdAt":%q}}]}}}`, id, field, updatedAt, eventAt)
			}
			capture := func(t *testing.T, hasNext bool, edges ...string) ([]nexadapter.AdapterInboundRecord, string, bool, error) {
				t.Helper()
				body := fmt.Sprintf(`{"data":{%q:{"edges":[%s],"pageInfo":{"hasNextPage":%t,"endCursor":"next"}}}}`, field+"Nodes", strings.Join(edges, ","), hasNext)
				state := projectionFixture(t, func(*http.Request) (*http.Response, error) {
					return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
				})
				state.ConnectionID = "shopify-primary-discounts"
				return captureShopifyDiscountsPage(context.Background(), state, since, through, formatDiscountSourceCursor(stream, "previous"))
			}

			valid := edge("1", "2026-07-22T11:00:00Z", "")
			for _, malformed := range []struct{ name, edge string }{
				{"null edge", `null`},
				{"missing node", `{}`},
				{"null node", `{"node":null}`},
				{"missing id", fmt.Sprintf(`{"node":{%q:{"updatedAt":"2026-07-22T11:00:00Z"}}}`, field)},
				{"blank id outside window", edge("  ", "2026-07-22T09:00:00Z", "")},
				{"missing update", fmt.Sprintf(`{"node":{"id":"2",%q:{"startsAt":"2026-07-22T11:00:00Z","endsAt":"2026-07-22T12:00:00Z"}}}`, field)},
				{"invalid update and event", edge("2", "bad", "bad")},
			} {
				for _, hasNext := range []bool{false, true} {
					t.Run(fmt.Sprintf("%s/hasNextPage=%t", malformed.name, hasNext), func(t *testing.T) {
						records, next, complete, err := capture(t, hasNext, valid, malformed.edge)
						if err == nil || len(records) != 0 || next != "" || complete {
							t.Fatalf("malformed page returned records=%d next=%q complete=%v err=%v", len(records), next, complete, err)
						}
					})
				}
			}

			t.Run("effective time and boundaries", func(t *testing.T) {
				records, next, complete, err := capture(t, true,
					edge("1", "2026-07-22T10:00:00Z", ""),
					edge("2", "", "2026-07-22T11:00:00Z"),
					edge("3", "bad", "2026-07-22T11:30:00Z"),
					edge("4", "2026-07-22T12:00:00Z", "2026-07-22T09:00:00Z"),
					edge("5", "2026-07-22T11:00:00Z", "2026-07-22T12:00:01Z"),
				)
				if err != nil || len(records) != 3 || next != formatDiscountSourceCursor(stream, "next") || complete {
					t.Fatalf("records=%d next=%q complete=%v err=%v", len(records), next, complete, err)
				}
				for i, want := range []time.Time{since.Add(time.Hour), since.Add(90 * time.Minute), through} {
					if got := records[i].Payload.Timestamp; got != want.UnixMilli() {
						t.Fatalf("record %d timestamp=%d, want %d", i, got, want.UnixMilli())
					}
				}
			})
		})
	}
}
