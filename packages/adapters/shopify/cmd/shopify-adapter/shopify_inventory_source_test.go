package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	nexadapter "github.com/nexus-project/adapter-sdk-go"
)

func captureInventoryFixture(t *testing.T, includeAll bool, pageInfo string, items ...string) ([]nexadapter.AdapterInboundRecord, string, bool, error) {
	t.Helper()
	edges := make([]string, len(items))
	for i, item := range items {
		edges[i] = fmt.Sprintf(`{"cursor":"inventory-%d","node":%s}`, i+1, item)
	}
	body := `{"data":{"inventoryItems":{"edges":[` + strings.Join(edges, ",") + `],"pageInfo":` + pageInfo + `}}}`
	t.Cleanup(resetShopifyGlobals)
	var requests atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/admin/oauth/access_token":
			_, _ = response.Write([]byte(`{"access_token":"token"}`))
		case "/admin/api/2026-01/graphql.json":
			requests.Add(1)
			var payload struct {
				Query     string         `json:"query"`
				Variables map[string]any `json:"variables"`
			}
			if err := json.NewDecoder(request.Body).Decode(&payload); err != nil {
				http.Error(response, err.Error(), http.StatusBadRequest)
				return
			}
			if payload.Variables["first"] != float64(100) {
				http.Error(response, "wrong page size", http.StatusBadRequest)
				return
			}
			if !strings.Contains(payload.Query, "inventoryLevels(first: 21)") || strings.Count(payload.Query, "pageInfo") != 2 {
				t.Errorf("expected level lookahead and pageInfo only for items and variants: %s", payload.Query)
			}
			_, _ = response.Write([]byte(body))
		default:
			http.NotFound(response, request)
		}
	}))
	defer server.Close()
	shopifyHTTPClient = server.Client()
	state := &shopifyState{
		ConnectionID: "shopify-primary",
		ShopDomain:   strings.TrimPrefix(server.URL, "https://"),
		ClientID:     "client", ClientSecret: "secret", APIVersion: "2026-01",
	}
	records, next, complete, err := captureShopifyInventoryPage(
		context.Background(), state,
		time.Date(2026, 7, 22, 10, 0, 0, 0, time.UTC),
		time.Date(2026, 7, 22, 12, 0, 0, 0, time.UTC),
		"", includeAll,
	)
	if requests.Load() != 1 {
		t.Fatalf("got %d GraphQL requests, want one", requests.Load())
	}
	return records, next, complete, err
}

const inventoryFinalPage = `{"hasNextPage":false,"endCursor":"inventory-1"}`

func TestCaptureShopifyInventoryPageIsOneProviderPageAndExact(t *testing.T) {
	const item = `{"id":"gid://shopify/InventoryItem/900719925474099312345","sku":"MOON-1","updatedAt":"2026-07-22T11:00:00Z","tracked":true,"variants":{"edges":[{"node":{"id":"gid://shopify/ProductVariant/900719925474099399999","inventoryPolicy":"CONTINUE","inventoryQuantity":7}}],"pageInfo":{"hasNextPage":false,"endCursor":"variant-1"}},"inventoryLevels":{"edges":[{"node":{"id":"gid://shopify/InventoryLevel/2","updatedAt":"2026-07-22T11:01:00Z","location":{"id":"gid://shopify/Location/3","name":"Borden"},"quantities":[{"name":"available","quantity":7}]}}]}}`
	records, next, complete, err := captureInventoryFixture(t, false, `{"hasNextPage":true,"endCursor":"inventory-next"}`, item)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 1 || next != "inventory-next" || complete {
		t.Fatalf("records=%d next=%q complete=%v", len(records), next, complete)
	}
	payloadJSON, _ := records[0].Payload.Payload["provider_object_json"].(string)
	if payloadJSON != item {
		t.Fatalf("exact provider inventory object missing: %q", payloadJSON)
	}
	if _, present := records[0].Payload.Metadata["raw_provider_payload"]; present {
		t.Fatal("provider object leaked into Nex control metadata")
	}
	row, _ := records[0].Payload.Metadata["row"].(map[string]any)
	bindings, _ := row["variant_bindings"].([]map[string]any)
	if len(bindings) != 1 || bindings[0]["variant_id"] != "900719925474099399999" || bindings[0]["inventory_policy"] != "continue" || bindings[0]["inventory_quantity"] != 7 {
		t.Fatalf("unexpected variant binding: %#v", bindings)
	}
}

func TestCaptureShopifyInventoryReconcileIncludesUnchangedRows(t *testing.T) {
	const item = `{"id":"gid://shopify/InventoryItem/1","sku":"MOON-1","updatedAt":"2020-01-01T00:00:00Z","tracked":true,"variants":{"edges":[],"pageInfo":{"hasNextPage":false}},"inventoryLevels":{"edges":[{"node":{"id":"gid://shopify/InventoryLevel/2","updatedAt":"2020-01-01T00:00:00Z","location":{"id":"gid://shopify/Location/3","name":"Borden"},"quantities":[{"name":"available","quantity":7}]}}]}}`
	records, _, complete, err := captureInventoryFixture(t, true, inventoryFinalPage, item)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 1 || !complete {
		t.Fatalf("reconcile records=%d complete=%v", len(records), complete)
	}
}

func TestCaptureShopifyInventoryPageRejectsTruncatedVariantBindings(t *testing.T) {
	const item = `{"id":"gid://shopify/InventoryItem/1","sku":"MOON-1","updatedAt":"2026-07-22T11:00:00Z","tracked":true,"variants":{"edges":[],"pageInfo":{"hasNextPage":true,"endCursor":"variant-10"}},"inventoryLevels":{"edges":[]}}`
	_, _, _, err := captureInventoryFixture(t, false, inventoryFinalPage, item)
	if err == nil || !strings.Contains(err.Error(), "more than 10 variant bindings") {
		t.Fatalf("expected truncated binding rejection, got %v", err)
	}
}

func inventoryVariantEdges(count int) string {
	edges := make([]string, count)
	for i := range edges {
		edges[i] = fmt.Sprintf(`{"node":{"id":"gid://shopify/ProductVariant/%d"}}`, i+1)
	}
	return "[" + strings.Join(edges, ", ") + "]"
}

func inventoryItemWithVariantEdges(edges, updated string) string {
	if edges != "" {
		edges = `"edges":` + edges + ","
	}
	return `{"id":"gid://shopify/InventoryItem/1", "updatedAt":"` + updated + `","variants":{` + edges + `"pageInfo":{"hasNextPage":false}},"inventoryLevels":{"edges":[{"node":{"id":"gid://shopify/InventoryLevel/99","location":{"id":"gid://shopify/Location/99"}}}]}}`
}

func TestCaptureShopifyInventoryRejectsMalformedVariantBindings(t *testing.T) {
	valid := inventoryItemWithLevels(1, 1)
	const more = `{"hasNextPage":true,"endCursor":"inventory-next"}`
	for name, edges := range map[string]string{
		"missing edges": "",
		"null edges":    "null",
		"non-array":     "{}",
		"null edge":     `[{"node":{"id":"gid://shopify/ProductVariant/1"}},null]`,
		"missing node":  `[{}]`,
		"null node":     `[{"node":null}]`,
		"missing id":    `[{"node":{}}]`,
		"null id":       `[{"node":{"id":null}}]`,
		"blank id":      `[{"node":{"id":"  \t"}}]`,
		"overflow":      inventoryVariantEdges(11),
	} {
		for mode, includeAll := range map[string]bool{"hot": false, "reconcile": true} {
			for window, updated := range map[string]string{"in": "2026-07-22T11:00:00Z", "out": "2020-01-01T00:00:00Z"} {
				t.Run(name+"/"+mode+"/"+window, func(t *testing.T) {
					item := inventoryItemWithVariantEdges(edges, updated)
					records, next, complete, err := captureInventoryFixture(t, includeAll, more, valid, item)
					if err == nil || len(records) != 0 || next != "" || complete {
						t.Fatalf("records=%d next=%q complete=%v err=%v", len(records), next, complete, err)
					}
				})
			}
		}
	}
}

func TestCaptureShopifyInventoryVariantBounds(t *testing.T) {
	for _, count := range []int{0, 10} {
		item := inventoryItemWithVariantEdges(inventoryVariantEdges(count), "2026-07-22T11:00:00Z")
		for mode, includeAll := range map[string]bool{"hot": false, "reconcile": true} {
			t.Run(fmt.Sprintf("%s/%d", mode, count), func(t *testing.T) {
				records, next, complete, err := captureInventoryFixture(t, includeAll, inventoryFinalPage, item)
				if err != nil || len(records) != 1 || next != "" || !complete {
					t.Fatalf("records=%d next=%q complete=%v err=%v", len(records), next, complete, err)
				}
				if records[0].Payload.Payload["provider_object_json"] != item {
					t.Fatal("inventory provider bytes changed")
				}
				row, _ := records[0].Payload.Metadata["row"].(map[string]any)
				bindings, _ := row["variant_bindings"].([]map[string]any)
				if len(bindings) != count {
					t.Fatalf("got %d variant bindings, want %d", len(bindings), count)
				}
				for i, binding := range bindings {
					if binding["variant_gid"] != fmt.Sprintf("gid://shopify/ProductVariant/%d", i+1) {
						t.Fatalf("unexpected binding %d: %#v", i, binding)
					}
				}
			})
		}
	}
}

func inventoryItemWithLevels(count, changedLevel int) string {
	levels := make([]string, count)
	for i := range levels {
		updated := "2020-01-01T00:00:00Z"
		if i+1 == changedLevel {
			updated = "2026-07-22T11:00:00Z"
		}
		levels[i] = fmt.Sprintf(`{"node":{"id":"gid://shopify/InventoryLevel/%d","updatedAt":"%s","location":{"id":"gid://shopify/Location/%d"}}}`, i+1, updated, i+1)
	}
	return `{"id":"gid://shopify/InventoryItem/2", "updatedAt":"2020-01-01T00:00:00Z","variants":{"edges":[],"pageInfo":{"hasNextPage":false}},"inventoryLevels":{"edges":[` + strings.Join(levels, ",") + `]}}`
}

func TestCaptureShopifyInventoryRejectsMalformedItemAndLevelIDs(t *testing.T) {
	valid := inventoryItemWithLevels(1, 1)
	const more = `{"hasNextPage":true,"endCursor":"inventory-next"}`
	const itemID = `"gid://shopify/InventoryItem/3"`
	const level = `{"node":{"id":"gid://shopify/InventoryLevel/3"}}`
	for name, tc := range map[string]struct{ id, edge string }{
		"blank item id":      {`"  \t"`, level},
		"empty item id":      {`""`, level},
		"null item id":       {`null`, level},
		"null level edge":    {itemID, `null`},
		"missing level node": {itemID, `{}`},
		"null level node":    {itemID, `{"node":null}`},
		"missing level id":   {itemID, `{"node":{}}`},
		"null level id":      {itemID, `{"node":{"id":null}}`},
		"blank level id":     {itemID, `{"node":{"id":"  \t"}}`},
	} {
		for mode, includeAll := range map[string]bool{"hot": false, "reconcile": true} {
			for window, updated := range map[string]string{"in": "2026-07-22T11:00:00Z", "out": "2020-01-01T00:00:00Z"} {
				t.Run(name+"/"+mode+"/"+window, func(t *testing.T) {
					item := fmt.Sprintf(`{"id":%s,"updatedAt":%q,"variants":{"edges":[],"pageInfo":{"hasNextPage":false}},"inventoryLevels":{"edges":[{"node":{"id":"gid://shopify/InventoryLevel/2"}},%s]}}`, tc.id, updated, tc.edge)
					records, next, complete, err := captureInventoryFixture(t, includeAll, more, valid, item)
					if err == nil || len(records) != 0 || next != "" || complete {
						t.Fatalf("records=%d next=%q complete=%v err=%v", len(records), next, complete, err)
					}
				})
			}
		}
	}
}

func TestCaptureShopifyInventoryLargeIDsAndItemTimeFallback(t *testing.T) {
	const itemID = "gid://shopify/InventoryItem/900719925474099312345"
	const levelID = "gid://shopify/InventoryLevel/900719925474099398765"
	const item = `{"id":"` + itemID + `","updatedAt":"2026-07-22T11:00:00Z","variants":{"edges":[],"pageInfo":{"hasNextPage":false}},"inventoryLevels":{"edges":[{"node":{"id":"` + levelID + `"}}]}}`
	for mode, includeAll := range map[string]bool{"hot": false, "reconcile": true} {
		t.Run(mode, func(t *testing.T) {
			records, next, complete, err := captureInventoryFixture(t, includeAll, inventoryFinalPage, inventoryItemWithLevels(0, 0), item)
			if err != nil || len(records) != 1 || next != "" || !complete {
				t.Fatalf("records=%d next=%q complete=%v err=%v", len(records), next, complete, err)
			}
			payload := records[0].Payload
			ids, _ := payload.Metadata["provider_ids"].(map[string]any)
			if ids["inventory_item_gid"] != itemID || ids["inventory_level_gid"] != levelID || payload.Payload["provider_object_json"] != item {
				t.Fatalf("inventory identity or provider object changed: %#v", ids)
			}
			if want := time.Date(2026, 7, 22, 11, 0, 0, 0, time.UTC).UnixMilli(); payload.Timestamp != want {
				t.Fatalf("timestamp=%d, want item timestamp %d", payload.Timestamp, want)
			}
		})
	}
}

func TestCaptureShopifyInventoryLevelBounds(t *testing.T) {
	for _, count := range []int{0, 20} {
		item := inventoryItemWithLevels(count, count)
		raw, err := decodeProviderJSONObject([]byte(item))
		if err != nil {
			t.Fatal(err)
		}
		wantFingerprint := snapshotFingerprint(raw)
		for mode, includeAll := range map[string]bool{"hot": false, "reconcile": true} {
			t.Run(fmt.Sprintf("%s/%d", mode, count), func(t *testing.T) {
				records, next, complete, err := captureInventoryFixture(t, includeAll, inventoryFinalPage, item)
				if err != nil || len(records) != count || next != "" || !complete {
					t.Fatalf("records=%d next=%q complete=%v err=%v", len(records), next, complete, err)
				}
				for i, record := range records {
					if record.Payload.Payload["provider_object_json"] != item || record.Payload.Metadata["snapshot_fingerprint_sha256"] != wantFingerprint {
						t.Fatalf("record %d changed inventory evidence or fingerprint", i)
					}
				}
			})
		}
	}
}

func TestCaptureShopifyInventoryRejectsLevelOverflow(t *testing.T) {
	const valid = `{"id":"gid://shopify/InventoryItem/1","updatedAt":"2026-07-22T11:00:00Z","variants":{"edges":[],"pageInfo":{"hasNextPage":false}},"inventoryLevels":{"edges":[{"node":{"id":"gid://shopify/InventoryLevel/99"}}]}}`
	const more = `{"hasNextPage":true,"endCursor":"inventory-next"}`
	for mode, includeAll := range map[string]bool{"hot": false, "reconcile": true} {
		for _, changed := range []int{0, 21} {
			t.Run(fmt.Sprintf("%s/changed-%d", mode, changed), func(t *testing.T) {
				records, next, complete, err := captureInventoryFixture(t, includeAll, more, valid, inventoryItemWithLevels(21, changed))
				if err == nil || !strings.Contains(err.Error(), "more than 20 inventory levels") || len(records) != 0 || next != "" || complete {
					t.Fatalf("records=%d next=%q complete=%v err=%v", len(records), next, complete, err)
				}
			})
		}
	}
}

func TestCaptureShopifyInventoryRejectsMalformedConnections(t *testing.T) {
	const variants = `"variants":{"edges":[],"pageInfo":{"hasNextPage":false}}`
	const levels = `"inventoryLevels":{"edges":[]}`
	for name, fields := range map[string]string{
		"absent levels":           variants,
		"null levels":             variants + `,"inventoryLevels":null`,
		"non-object levels":       variants + `,"inventoryLevels":[]`,
		"absent edges":            variants + `,"inventoryLevels":{}`,
		"null edges":              variants + `,"inventoryLevels":{"edges":null}`,
		"non-array edges":         variants + `,"inventoryLevels":{"edges":{}}`,
		"absent variants":         levels,
		"absent pageInfo":         levels + `,"variants":{"edges":[]}`,
		"null pageInfo":           levels + `,"variants":{"edges":[],"pageInfo":null}`,
		"non-object pageInfo":     levels + `,"variants":{"edges":[],"pageInfo":[]}`,
		"absent hasNextPage":      levels + `,"variants":{"edges":[],"pageInfo":{}}`,
		"null hasNextPage":        levels + `,"variants":{"edges":[],"pageInfo":{"hasNextPage":null}}`,
		"non-boolean hasNextPage": levels + `,"variants":{"edges":[],"pageInfo":{"hasNextPage":"false"}}`,
	} {
		t.Run(name, func(t *testing.T) {
			item := `{"id":"gid://shopify/InventoryItem/1","updatedAt":"2020-01-01T00:00:00Z",` + fields + `}`
			records, next, complete, err := captureInventoryFixture(t, false, inventoryFinalPage, item)
			if err == nil || len(records) != 0 || next != "" || complete {
				t.Fatalf("records=%d next=%q complete=%v err=%v", len(records), next, complete, err)
			}
		})
	}
}

func TestInventoryRecordIgnoresOnlyPollWindow(t *testing.T) {
	state := &shopifyState{ConnectionID: "shopify-primary", ShopDomain: "shop.myshopify.com"}
	read := func(since, through, quantity string) nexadapter.AdapterInboundRecord {
		var item shopifyGraphQLInventoryItem
		body := `{"id":"gid://shopify/InventoryItem/1","inventoryLevels":{"edges":[{"node":{"id":"gid://shopify/InventoryLevel/2","quantities":[{"name":"available","quantity":` + quantity + `} ]}}]}}`
		if err := json.Unmarshal([]byte(body), &item); err != nil {
			t.Fatal(err)
		}
		request := shopifySourceRequest{Request: map[string]any{"request_since": since, "window_through": through, "operation": "SourceInventory"}}
		row := buildInventoryRecords(state, item, request)[0]
		if request.Request["request_since"] != since || request.Request["window_through"] != through {
			t.Fatal("mutated source lease")
		}
		saved := row.Payload.Metadata["source_request"].(map[string]any)["request"].(map[string]any)
		if len(saved) != 1 || saved["operation"] != "SourceInventory" {
			t.Fatal("unexpected saved request")
		}
		return row
	}
	a, b, c := read("a", "b", "7"), read("b", "c", "7"), read("c", "d", "8")
	if !reflect.DeepEqual(a, b) || reflect.DeepEqual(b, c) {
		t.Fatal("inventory snapshot failed to isolate poll window from quantity")
	}
}
