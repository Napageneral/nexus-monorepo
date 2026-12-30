package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	nexadapter "github.com/nexus-project/adapter-sdk-go"
)

const sourcePageEnd = `
    pageInfo { hasNextPage endCursor }
  }
}`

const shopifyProductsSourceDocument = `query SourceProducts($first: Int!, $after: String, $query: String!, $reverse: Boolean!, $sortKey: ProductSortKeys!, $savedSearchId: ID) {
  products(first: $first, after: $after, query: $query, reverse: $reverse, sortKey: $sortKey, savedSearchId: $savedSearchId) {
    edges { cursor node { id title handle updatedAt tags status vendor productType } }` + sourcePageEnd

const shopifyCollectionsSourceDocument = `query SourceCollections($first: Int!, $after: String, $query: String!, $reverse: Boolean!, $sortKey: CollectionSortKeys!) {
  collections(first: $first, after: $after, query: $query, reverse: $reverse, sortKey: $sortKey) {
    edges {
      cursor
      node {
        id title handle updatedAt templateSuffix
        productsCount { count }
        ruleSet { appliedDisjunctively rules { column relation condition } }
      }
    }` + sourcePageEnd

const shopifyFulfillmentsSourceDocument = `query SourceFulfillments($first: Int!, $after: String, $query: String!, $reverse: Boolean!, $sortKey: FulfillmentOrderSortKeys!) {
  fulfillmentOrders(first: $first, after: $after, query: $query, reverse: $reverse, sortKey: $sortKey) {
    edges { cursor node { id updatedAt status requestStatus fulfillAt orderName orderId } }` + sourcePageEnd

const shopifyCodeDiscountsSourceDocument = `query SourceCodeDiscounts($first: Int!, $after: String, $query: String!, $reverse: Boolean!, $sortKey: CodeDiscountSortKeys!) {
  codeDiscountNodes(first: $first, after: $after, query: $query, reverse: $reverse, sortKey: $sortKey) {
    edges {
      cursor
      node {
        id
        events(first: 1) { edges { node { createdAt } } }
        codeDiscount {
          __typename
          ... on DiscountCodeBasic { title status startsAt endsAt updatedAt }
          ... on DiscountCodeBxgy { title status startsAt endsAt updatedAt }
          ... on DiscountCodeFreeShipping { title status startsAt endsAt updatedAt }
          ... on DiscountCodeApp { title status startsAt endsAt updatedAt }
        }
      }
    }` + sourcePageEnd

const shopifyAutomaticDiscountsSourceDocument = `query SourceAutomaticDiscounts($first: Int!, $after: String, $query: String!, $reverse: Boolean!) {
  automaticDiscountNodes(first: $first, after: $after, query: $query, reverse: $reverse) {
    edges {
      cursor
      node {
        id
        events(first: 1) { edges { node { createdAt } } }
        automaticDiscount {
          __typename
          ... on DiscountAutomaticBasic { title status startsAt endsAt updatedAt }
          ... on DiscountAutomaticBxgy { title status startsAt endsAt updatedAt }
          ... on DiscountAutomaticFreeShipping { title status startsAt endsAt updatedAt }
          ... on DiscountAutomaticApp { title status startsAt endsAt updatedAt }
        }
      }
    }` + sourcePageEnd

const shopifyMarketingSourceDocument = `query SourceMarketing($first: Int!, $after: String, $query: String!, $reverse: Boolean!, $sortKey: MarketingActivitySortKeys!) {
  marketingActivities(first: $first, after: $after, query: $query, reverse: $reverse, sortKey: $sortKey) {
    edges { cursor node { id title status updatedAt marketingChannel tactic } }` + sourcePageEnd

func sourceGraphQLRequest(state *shopifyState, operation string, since, through time.Time, after string, snapshot bool) shopifySourceRequest {
	return shopifySourceRequest{
		APIBaseURL: fmt.Sprintf(defaultShopifyBaseURL, state.ShopDomain, state.APIVersion),
		Path:       shopifyGraphQLProjectionPath,
		Request: map[string]any{
			"operation":           operation,
			"page_size":           shopifyGraphQLPageSize,
			"api_version":         state.APIVersion,
			"request_since":       since.UTC().Format(time.RFC3339Nano),
			"window_through":      through.UTC().Format(time.RFC3339Nano),
			"request_cursor":      emptyToNil(after),
			"local_snapshot_scan": snapshot,
		},
	}
}

func sourcePageResult(records []nexadapter.AdapterInboundRecord, pageInfo shopifyGraphQLPageInfo) ([]nexadapter.AdapterInboundRecord, string, bool, error) {
	if len(records) > shopifySourceMaxRecords {
		return nil, "", false, fmt.Errorf("Shopify source page expanded beyond %d records", shopifySourceMaxRecords)
	}
	if !pageInfo.HasNextPage {
		return records, "", true, nil
	}
	next := strings.TrimSpace(pageInfo.EndCursor)
	if next == "" {
		return nil, "", false, errors.New("Shopify source page is missing next cursor")
	}
	return records, next, false, nil
}

func sourceRecords[Edge, Node any](
	state *shopifyState, request shopifySourceRequest, since, through time.Time,
	edges []Edge, pageInfo shopifyGraphQLPageInfo, unpack func(Edge) (Node, string, string),
	build func(*shopifyState, Node, shopifySourceRequest) nexadapter.AdapterInboundRecord,
) ([]nexadapter.AdapterInboundRecord, string, bool, error) {
	records := make([]nexadapter.AdapterInboundRecord, 0, len(edges))
	for i, edge := range edges {
		node, id, updatedAt := unpack(edge)
		// A null edge or missing node also decodes to a zero-value node.
		if strings.TrimSpace(id) == "" {
			return nil, "", false, fmt.Errorf("Shopify %s edges[%d].node.id is missing or blank", request.Request["operation"], i)
		}
		updated := parseShopifyUpdatedAt(updatedAt)
		if updated.IsZero() {
			return nil, "", false, fmt.Errorf("Shopify %s edges[%d].node.updatedAt is missing or invalid", request.Request["operation"], i)
		}
		if !updated.After(since) || updated.After(through) {
			continue
		}
		records = append(records, build(state, node, request))
	}
	return sourcePageResult(records, pageInfo)
}

func captureShopifyProductsPage(ctx context.Context, state *shopifyState, since, through time.Time, after string) ([]nexadapter.AdapterInboundRecord, string, bool, error) {
	variables := projectionVariables("", after, "UPDATED_AT")
	variables["savedSearchId"] = nil
	connection, err := projectionPage[shopifyProductConnection](ctx, state, shopifyProductsSourceDocument, variables, "SourceProducts", "products")
	if err != nil {
		return nil, "", false, err
	}
	request := sourceGraphQLRequest(state, "SourceProducts", since, through, after, true)
	return sourceRecords(state, request, since, through, connection.Edges, connection.PageInfo,
		func(edge shopifyProductEdge) (shopifyGraphQLProduct, string, string) {
			return edge.Node, edge.Node.ID, edge.Node.UpdatedAt
		}, buildProductRecord)
}

func captureShopifyCollectionsPage(ctx context.Context, state *shopifyState, since, through time.Time, after string) ([]nexadapter.AdapterInboundRecord, string, bool, error) {
	variables := projectionVariables("", after, "UPDATED_AT")
	connection, err := projectionPage[shopifyCollectionConnection](ctx, state, shopifyCollectionsSourceDocument, variables, "SourceCollections", "collections")
	if err != nil {
		return nil, "", false, err
	}
	request := sourceGraphQLRequest(state, "SourceCollections", since, through, after, true)
	return sourceRecords(state, request, since, through, connection.Edges, connection.PageInfo,
		func(edge shopifyCollectionEdge) (shopifyGraphQLCollection, string, string) {
			return edge.Node, edge.Node.ID, edge.Node.UpdatedAt
		}, buildCollectionRecord)
}

func captureShopifyFulfillmentsPage(ctx context.Context, state *shopifyState, since, through time.Time, after string) ([]nexadapter.AdapterInboundRecord, string, bool, error) {
	query := shopifyUpdatedWindowFilter(since, through)
	variables := projectionVariables(query, after, "UPDATED_AT")
	connection, err := projectionPage[shopifyFulfillmentOrderConnection](ctx, state, shopifyFulfillmentsSourceDocument, variables, "SourceFulfillments", "fulfillmentOrders")
	if err != nil {
		return nil, "", false, err
	}
	request := sourceGraphQLRequest(state, "SourceFulfillments", since, through, after, false)
	request.Request["query"] = query
	return sourceRecords(state, request, since, through, connection.Edges, connection.PageInfo,
		func(edge shopifyFulfillmentOrderEdge) (shopifyGraphQLFulfillmentOrder, string, string) {
			return edge.Node, edge.Node.ID, edge.Node.UpdatedAt
		}, buildFulfillmentRecord)
}

type discountSourceCursor struct {
	Stream string
	After  string
}

func parseDiscountSourceCursor(value string) (discountSourceCursor, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return discountSourceCursor{Stream: "code"}, nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil {
		return discountSourceCursor{}, errors.New("invalid Shopify discount page cursor")
	}
	parts := strings.SplitN(string(raw), "\x00", 2)
	if len(parts) != 2 || (parts[0] != "code" && parts[0] != "automatic") {
		return discountSourceCursor{}, errors.New("invalid Shopify discount page cursor")
	}
	return discountSourceCursor{Stream: parts[0], After: parts[1]}, nil
}

func formatDiscountSourceCursor(stream, after string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(stream + "\x00" + after))
}

func captureShopifyDiscountsPage(ctx context.Context, state *shopifyState, since, through time.Time, cursorValue string) ([]nexadapter.AdapterInboundRecord, string, bool, error) {
	cursor, err := parseDiscountSourceCursor(cursorValue)
	if err != nil {
		return nil, "", false, err
	}
	query := shopifyUpdatedWindowFilter(since, through)
	variables := projectionVariables(query, cursor.After, "")
	operation := "SourceAutomaticDiscounts"
	if cursor.Stream == "code" {
		operation = "SourceCodeDiscounts"
		variables["sortKey"] = "UPDATED_AT"
	}
	request := sourceGraphQLRequest(state, operation, since, through, cursorValue, false)
	request.Request["query"] = query
	var records []nexadapter.AdapterInboundRecord
	add := func(i int, id string, details shopifyGraphQLDiscountDetails, events shopifyDiscountEventConnection, raw json.RawMessage, payload map[string]any) error {
		if strings.TrimSpace(id) == "" {
			return fmt.Errorf("Shopify %s edges[%d].node.id is missing or blank", operation, i)
		}
		updatedAt := discountUpdatedAt(details.UpdatedAt, events, details.StartsAt, details.EndsAt)
		updated := parseShopifyUpdatedAt(updatedAt)
		if updated.IsZero() {
			return fmt.Errorf("Shopify %s edges[%d].node has no valid updatedAt or event createdAt", operation, i)
		}
		if !updated.After(since) || updated.After(through) {
			return nil
		}
		records = append(records, buildDiscountRecord(state, shopifyGraphQLDiscountRecord{
			NodeGID: id, DiscountType: details.TypeName, Title: details.Title,
			Status: details.Status, StartsAt: details.StartsAt, EndsAt: details.EndsAt,
			UpdatedAt: updatedAt, rawProviderJSON: raw, rawProviderPayload: payload,
		}, request))
		return nil
	}

	var info shopifyGraphQLPageInfo
	if cursor.Stream == "code" {
		page, err := projectionPage[shopifyCodeDiscountNodeConnection](ctx, state, shopifyCodeDiscountsSourceDocument, variables, operation, "codeDiscountNodes")
		if err != nil {
			return nil, "", false, err
		}
		info = page.PageInfo
		records = make([]nexadapter.AdapterInboundRecord, 0, len(page.Edges))
		for i, edge := range page.Edges {
			node := edge.Node
			if err := add(i, node.ID, node.CodeDiscount, node.Events, node.rawProviderJSON, node.rawProviderPayload); err != nil {
				return nil, "", false, err
			}
		}
	} else {
		page, err := projectionPage[shopifyAutomaticDiscountNodeConnection](ctx, state, shopifyAutomaticDiscountsSourceDocument, variables, operation, "automaticDiscountNodes")
		if err != nil {
			return nil, "", false, err
		}
		info = page.PageInfo
		records = make([]nexadapter.AdapterInboundRecord, 0, len(page.Edges))
		for i, edge := range page.Edges {
			node := edge.Node
			if err := add(i, node.ID, node.AutomaticDiscount, node.Events, node.rawProviderJSON, node.rawProviderPayload); err != nil {
				return nil, "", false, err
			}
		}
	}
	if info.HasNextPage {
		next := strings.TrimSpace(info.EndCursor)
		if next == "" {
			return nil, "", false, errors.New("Shopify discounts missing next cursor")
		}
		return records, formatDiscountSourceCursor(cursor.Stream, next), false, nil
	}
	if cursor.Stream == "code" {
		return records, formatDiscountSourceCursor("automatic", ""), false, nil
	}
	return records, "", true, nil
}

func captureShopifyMarketingPage(ctx context.Context, state *shopifyState, since, through time.Time, after string) ([]nexadapter.AdapterInboundRecord, string, bool, error) {
	query := shopifyUpdatedWindowFilter(since, through)
	variables := projectionVariables(query, after, "ID")
	connection, err := projectionPage[shopifyMarketingActivityConnection](ctx, state, shopifyMarketingSourceDocument, variables, "SourceMarketing", "marketingActivities")
	if err != nil {
		return nil, "", false, err
	}
	request := sourceGraphQLRequest(state, "SourceMarketing", since, through, after, false)
	request.Request["query"] = query
	return sourceRecords(state, request, since, through, connection.Edges, connection.PageInfo,
		func(edge shopifyMarketingActivityEdge) (shopifyGraphQLMarketingActivity, string, string) {
			return edge.Node, edge.Node.ID, edge.Node.UpdatedAt
		}, buildMarketingRecord)
}
