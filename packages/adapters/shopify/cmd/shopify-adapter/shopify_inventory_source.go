package main

import (
	"context"
	"fmt"
	"strings"
	"time"

	nexadapter "github.com/nexus-project/adapter-sdk-go"
)

const shopifyInventorySourceDocument = `query SourceInventory($first: Int!, $after: String, $query: String!, $reverse: Boolean!) {
  inventoryItems(first: $first, after: $after, query: $query, reverse: $reverse) {
    edges {
      cursor
      node {
        id
        sku
        updatedAt
        tracked
        variants(first: 10) {
          edges {
            node {
              id
              inventoryPolicy
              inventoryQuantity
            }
          }
          pageInfo { hasNextPage endCursor }
        }
        inventoryLevels(first: 20) {
          edges {
            node {
              id
              updatedAt
              location { id name }
              quantities(names: ["available"]) { name quantity }
            }
          }
        }
      }
    }
    pageInfo { hasNextPage endCursor }
  }
}`

func captureShopifyInventoryPage(
	ctx context.Context,
	state *shopifyState,
	since time.Time,
	through time.Time,
	after string,
	includeAll bool,
) ([]nexadapter.AdapterInboundRecord, string, bool, error) {
	response, err := executeShopifyGraphQL(ctx, state, shopifyInventorySourceDocument, map[string]any{
		"first":   shopifyGraphQLPageSize,
		"after":   emptyToNil(after),
		"query":   "",
		"reverse": false,
	}, "SourceInventory")
	if err != nil {
		return nil, "", false, err
	}
	connection, err := decodeGraphQLField[shopifyInventoryItemConnection](response, "inventoryItems")
	if err != nil {
		return nil, "", false, err
	}
	sourceRequest := sourceGraphQLRequest(state, "SourceInventory", since, through, after, true)
	sourceRequest.Request["query"] = nil
	records := make([]nexadapter.AdapterInboundRecord, 0, len(connection.Edges))
	inWindow := func(value string) bool {
		updated := parseShopifyUpdatedAt(value)
		return updated.After(since) && !updated.After(through)
	}
	for _, edge := range connection.Edges {
		item := edge.Node
		if strings.TrimSpace(item.ID) == "" {
			continue
		}
		if item.Variants.PageInfo.HasNextPage {
			return nil, "", false, fmt.Errorf("Shopify inventory item %s has more than 10 variant bindings", item.ID)
		}
		include := includeAll || inWindow(item.UpdatedAt)
		for _, level := range item.InventoryLevels.Edges {
			if inWindow(level.Node.UpdatedAt) {
				include = true
				break
			}
		}
		if include {
			records = append(records, buildInventoryRecords(state, item, sourceRequest)...)
		}
	}
	if len(records) > shopifySourceMaxRecords {
		return nil, "", false, fmt.Errorf("Shopify inventory page expanded beyond %d source records", shopifySourceMaxRecords)
	}
	return sourcePageResult(records, connection.PageInfo)
}
