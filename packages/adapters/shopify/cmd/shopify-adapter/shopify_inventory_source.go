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
        inventoryLevels(first: 21) {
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

const shopifyInventoryVariantLimit = 10

// Request one extra level to detect overflow without adding pagination fields
// to the provider object used for inventory fingerprints.
const shopifyInventoryLevelLimit = 20

func validateInventoryConnections(item shopifyGraphQLInventoryItem) error {
	if strings.TrimSpace(item.ID) == "" {
		return fmt.Errorf("Shopify inventory item id must be a nonblank string")
	}
	// The typed bool alone cannot distinguish false from missing or null.
	variants, _ := item.rawProviderPayload["variants"].(map[string]any)
	pageInfo, _ := variants["pageInfo"].(map[string]any)
	hasNextPage, ok := pageInfo["hasNextPage"].(bool)
	if !ok {
		return fmt.Errorf("Shopify inventory item %s variants.pageInfo.hasNextPage must be a boolean", item.ID)
	}
	variantEdges, ok := variants["edges"].([]any)
	if !ok || variantEdges == nil {
		return fmt.Errorf("Shopify inventory item %s variants.edges must be an array", item.ID)
	}
	if hasNextPage || len(variantEdges) > shopifyInventoryVariantLimit {
		return fmt.Errorf("Shopify inventory item %s has more than %d variant bindings", item.ID, shopifyInventoryVariantLimit)
	}
	if err := validateInventoryEdgeIDs(item.ID, "variants", variantEdges); err != nil {
		return err
	}
	levels, _ := item.rawProviderPayload["inventoryLevels"].(map[string]any)
	levelEdges, ok := levels["edges"].([]any)
	if !ok || levelEdges == nil {
		return fmt.Errorf("Shopify inventory item %s inventoryLevels.edges must be an array", item.ID)
	}
	if len(levelEdges) > shopifyInventoryLevelLimit {
		return fmt.Errorf("Shopify inventory item %s has more than %d inventory levels", item.ID, shopifyInventoryLevelLimit)
	}
	return validateInventoryEdgeIDs(item.ID, "inventoryLevels", levelEdges)
}

func validateInventoryEdgeIDs(itemID, connection string, edges []any) error {
	for i, value := range edges {
		edge, _ := value.(map[string]any)
		node, _ := edge["node"].(map[string]any)
		id, _ := node["id"].(string)
		if strings.TrimSpace(id) == "" {
			return fmt.Errorf("Shopify inventory item %s %s.edges[%d].node.id must be a nonblank string", itemID, connection, i)
		}
	}
	return nil
}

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
	// Check the entire page before filtering. A missing level or binding may be the only change.
	for _, edge := range connection.Edges {
		if err := validateInventoryConnections(edge.Node); err != nil {
			return nil, "", false, err
		}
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
