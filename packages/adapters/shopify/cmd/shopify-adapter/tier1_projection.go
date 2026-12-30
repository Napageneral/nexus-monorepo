package main

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"strings"
	"time"

	nexadapter "github.com/nexus-project/adapter-sdk-go"
)

const (
	shopifyGraphQLProjectionPath = "/graphql.json"
	shopifyGraphQLPageSize       = 100
	maxProjectionPages           = 10_000
)

type shopifyGraphQLPageInfo struct {
	HasNextPage bool   `json:"hasNextPage"`
	EndCursor   string `json:"endCursor"`
}

type shopifyCustomerEdge struct {
	Cursor string                 `json:"cursor"`
	Node   shopifyGraphQLCustomer `json:"node"`
}

type shopifyCustomerConnection struct {
	Edges    []shopifyCustomerEdge  `json:"edges"`
	PageInfo shopifyGraphQLPageInfo `json:"pageInfo"`
}

type shopifyGraphQLCustomer struct {
	ID                 string                          `json:"id"`
	DisplayName        string                          `json:"displayName"`
	FirstName          string                          `json:"firstName"`
	LastName           string                          `json:"lastName"`
	Email              string                          `json:"email"`
	Phone              string                          `json:"phone"`
	CreatedAt          string                          `json:"createdAt"`
	UpdatedAt          string                          `json:"updatedAt"`
	Tags               []string                        `json:"tags"`
	State              string                          `json:"state"`
	VerifiedEmail      bool                            `json:"verifiedEmail"`
	DefaultAddress     *shopifyGraphQLCustomerAddress  `json:"defaultAddress"`
	Addresses          []shopifyGraphQLCustomerAddress `json:"addresses"`
	rawProviderJSON    json.RawMessage
	rawProviderPayload map[string]any
}

type shopifyGraphQLCustomerAddress struct {
	ID            string `json:"id"`
	FirstName     string `json:"firstName"`
	LastName      string `json:"lastName"`
	Name          string `json:"name"`
	Company       string `json:"company"`
	Address1      string `json:"address1"`
	Address2      string `json:"address2"`
	City          string `json:"city"`
	Province      string `json:"province"`
	ProvinceCode  string `json:"provinceCode"`
	Country       string `json:"country"`
	CountryCodeV2 string `json:"countryCodeV2"`
	Zip           string `json:"zip"`
	Phone         string `json:"phone"`
}

func decodeProjection(data []byte, decoded any) (map[string]any, error) {
	if err := json.Unmarshal(data, decoded); err != nil {
		return nil, err
	}
	return decodeProviderJSONObject(data)
}

func (customer *shopifyGraphQLCustomer) UnmarshalJSON(data []byte) error {
	type decodedShopifyGraphQLCustomer shopifyGraphQLCustomer
	var decoded decodedShopifyGraphQLCustomer
	raw, err := decodeProjection(data, &decoded)
	if err != nil {
		return err
	}
	*customer = shopifyGraphQLCustomer(decoded)
	customer.rawProviderJSON = append(json.RawMessage(nil), data...)
	customer.rawProviderPayload = raw
	return nil
}

type shopifyProductEdge struct {
	Cursor string                `json:"cursor"`
	Node   shopifyGraphQLProduct `json:"node"`
}

type shopifyProductConnection struct {
	Edges    []shopifyProductEdge   `json:"edges"`
	PageInfo shopifyGraphQLPageInfo `json:"pageInfo"`
}

type shopifyGraphQLProduct struct {
	ID                 string   `json:"id"`
	Title              string   `json:"title"`
	Handle             string   `json:"handle"`
	UpdatedAt          string   `json:"updatedAt"`
	Tags               []string `json:"tags"`
	Status             string   `json:"status"`
	Vendor             string   `json:"vendor"`
	ProductType        string   `json:"productType"`
	rawProviderJSON    json.RawMessage
	rawProviderPayload map[string]any
}

func (product *shopifyGraphQLProduct) UnmarshalJSON(data []byte) error {
	type decodedProduct shopifyGraphQLProduct
	var decoded decodedProduct
	raw, err := decodeProjection(data, &decoded)
	if err != nil {
		return err
	}
	*product = shopifyGraphQLProduct(decoded)
	product.rawProviderJSON = append(json.RawMessage(nil), data...)
	product.rawProviderPayload = raw
	return nil
}

type shopifyCollectionEdge struct {
	Cursor string                   `json:"cursor"`
	Node   shopifyGraphQLCollection `json:"node"`
}

type shopifyCollectionConnection struct {
	Edges    []shopifyCollectionEdge `json:"edges"`
	PageInfo shopifyGraphQLPageInfo  `json:"pageInfo"`
}

type shopifyGraphQLCollectionCount struct {
	Count int `json:"count"`
}

type shopifyGraphQLCollectionRule struct {
	Column    string `json:"column"`
	Relation  string `json:"relation"`
	Condition string `json:"condition"`
}

type shopifyGraphQLCollectionRuleSet struct {
	AppliedDisjunctively bool                           `json:"appliedDisjunctively"`
	Rules                []shopifyGraphQLCollectionRule `json:"rules"`
}

type shopifyGraphQLCollection struct {
	ID                 string                           `json:"id"`
	Title              string                           `json:"title"`
	Handle             string                           `json:"handle"`
	UpdatedAt          string                           `json:"updatedAt"`
	TemplateSuffix     string                           `json:"templateSuffix"`
	ProductsCount      shopifyGraphQLCollectionCount    `json:"productsCount"`
	RuleSet            *shopifyGraphQLCollectionRuleSet `json:"ruleSet"`
	rawProviderJSON    json.RawMessage
	rawProviderPayload map[string]any
}

func (collection *shopifyGraphQLCollection) UnmarshalJSON(data []byte) error {
	type decodedCollection shopifyGraphQLCollection
	var decoded decodedCollection
	raw, err := decodeProjection(data, &decoded)
	if err != nil {
		return err
	}
	*collection = shopifyGraphQLCollection(decoded)
	collection.rawProviderJSON = append(json.RawMessage(nil), data...)
	collection.rawProviderPayload = raw
	return nil
}

type shopifyInventoryItemEdge struct {
	Cursor string                      `json:"cursor"`
	Node   shopifyGraphQLInventoryItem `json:"node"`
}

type shopifyInventoryItemConnection struct {
	Edges    []shopifyInventoryItemEdge `json:"edges"`
	PageInfo shopifyGraphQLPageInfo     `json:"pageInfo"`
}

type shopifyInventoryLevelEdge struct {
	Node shopifyGraphQLInventoryLevel `json:"node"`
}

type shopifyInventoryLevelConnection struct {
	Edges []shopifyInventoryLevelEdge `json:"edges"`
}

type shopifyInventoryVariant struct {
	ID                string `json:"id"`
	InventoryPolicy   string `json:"inventoryPolicy"`
	InventoryQuantity int    `json:"inventoryQuantity"`
}

type shopifyInventoryVariantEdge struct {
	Node shopifyInventoryVariant `json:"node"`
}

type shopifyInventoryVariantConnection struct {
	Edges    []shopifyInventoryVariantEdge `json:"edges"`
	PageInfo shopifyGraphQLPageInfo        `json:"pageInfo"`
}

type shopifyGraphQLLocation struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type shopifyGraphQLQuantity struct {
	Name     string `json:"name"`
	Quantity int    `json:"quantity"`
}

type shopifyGraphQLInventoryLevel struct {
	ID         string                   `json:"id"`
	UpdatedAt  string                   `json:"updatedAt"`
	Location   shopifyGraphQLLocation   `json:"location"`
	Quantities []shopifyGraphQLQuantity `json:"quantities"`
}

type shopifyGraphQLInventoryItem struct {
	ID                 string                            `json:"id"`
	SKU                string                            `json:"sku"`
	UpdatedAt          string                            `json:"updatedAt"`
	Tracked            bool                              `json:"tracked"`
	Variants           shopifyInventoryVariantConnection `json:"variants"`
	InventoryLevels    shopifyInventoryLevelConnection   `json:"inventoryLevels"`
	rawProviderJSON    json.RawMessage
	rawProviderPayload map[string]any
}

func (item *shopifyGraphQLInventoryItem) UnmarshalJSON(data []byte) error {
	type decodedInventoryItem shopifyGraphQLInventoryItem
	var decoded decodedInventoryItem
	raw, err := decodeProjection(data, &decoded)
	if err != nil {
		return err
	}
	*item = shopifyGraphQLInventoryItem(decoded)
	item.rawProviderJSON = append(json.RawMessage(nil), data...)
	item.rawProviderPayload = raw
	return nil
}

type shopifyFulfillmentOrderEdge struct {
	Cursor string                         `json:"cursor"`
	Node   shopifyGraphQLFulfillmentOrder `json:"node"`
}

type shopifyFulfillmentOrderConnection struct {
	Edges    []shopifyFulfillmentOrderEdge `json:"edges"`
	PageInfo shopifyGraphQLPageInfo        `json:"pageInfo"`
}

type shopifyGraphQLFulfillmentOrder struct {
	ID                 string `json:"id"`
	UpdatedAt          string `json:"updatedAt"`
	Status             string `json:"status"`
	RequestStatus      string `json:"requestStatus"`
	FulfillAt          string `json:"fulfillAt"`
	OrderName          string `json:"orderName"`
	OrderID            string `json:"orderId"`
	rawProviderJSON    json.RawMessage
	rawProviderPayload map[string]any
}

func (fulfillment *shopifyGraphQLFulfillmentOrder) UnmarshalJSON(data []byte) error {
	type decodedFulfillment shopifyGraphQLFulfillmentOrder
	var decoded decodedFulfillment
	raw, err := decodeProjection(data, &decoded)
	if err != nil {
		return err
	}
	*fulfillment = shopifyGraphQLFulfillmentOrder(decoded)
	fulfillment.rawProviderJSON = append(json.RawMessage(nil), data...)
	fulfillment.rawProviderPayload = raw
	return nil
}

type shopifyDiscountEventEdge struct {
	Node shopifyDiscountEvent `json:"node"`
}

type shopifyDiscountEventConnection struct {
	Edges []shopifyDiscountEventEdge `json:"edges"`
}

type shopifyDiscountEvent struct {
	CreatedAt string `json:"createdAt"`
}

type shopifyGraphQLDiscountDetails struct {
	TypeName  string `json:"__typename"`
	Title     string `json:"title"`
	Status    string `json:"status"`
	StartsAt  string `json:"startsAt"`
	EndsAt    string `json:"endsAt"`
	UpdatedAt string `json:"updatedAt"`
}

type shopifyCodeDiscountNodeEdge struct {
	Cursor string                         `json:"cursor"`
	Node   shopifyGraphQLCodeDiscountNode `json:"node"`
}

type shopifyCodeDiscountNodeConnection struct {
	Edges    []shopifyCodeDiscountNodeEdge `json:"edges"`
	PageInfo shopifyGraphQLPageInfo        `json:"pageInfo"`
}

type shopifyGraphQLCodeDiscountNode struct {
	ID                 string                         `json:"id"`
	Events             shopifyDiscountEventConnection `json:"events"`
	CodeDiscount       shopifyGraphQLDiscountDetails  `json:"codeDiscount"`
	rawProviderJSON    json.RawMessage
	rawProviderPayload map[string]any
}

func (node *shopifyGraphQLCodeDiscountNode) UnmarshalJSON(data []byte) error {
	type decodedNode shopifyGraphQLCodeDiscountNode
	var decoded decodedNode
	raw, err := decodeProjection(data, &decoded)
	if err != nil {
		return err
	}
	*node = shopifyGraphQLCodeDiscountNode(decoded)
	node.rawProviderJSON = append(json.RawMessage(nil), data...)
	node.rawProviderPayload = raw
	return nil
}

type shopifyAutomaticDiscountNodeEdge struct {
	Cursor string                              `json:"cursor"`
	Node   shopifyGraphQLAutomaticDiscountNode `json:"node"`
}

type shopifyAutomaticDiscountNodeConnection struct {
	Edges    []shopifyAutomaticDiscountNodeEdge `json:"edges"`
	PageInfo shopifyGraphQLPageInfo             `json:"pageInfo"`
}

type shopifyGraphQLAutomaticDiscountNode struct {
	ID                 string                         `json:"id"`
	Events             shopifyDiscountEventConnection `json:"events"`
	AutomaticDiscount  shopifyGraphQLDiscountDetails  `json:"automaticDiscount"`
	rawProviderJSON    json.RawMessage
	rawProviderPayload map[string]any
}

func (node *shopifyGraphQLAutomaticDiscountNode) UnmarshalJSON(data []byte) error {
	type decodedNode shopifyGraphQLAutomaticDiscountNode
	var decoded decodedNode
	raw, err := decodeProjection(data, &decoded)
	if err != nil {
		return err
	}
	*node = shopifyGraphQLAutomaticDiscountNode(decoded)
	node.rawProviderJSON = append(json.RawMessage(nil), data...)
	node.rawProviderPayload = raw
	return nil
}

type shopifyGraphQLDiscountRecord struct {
	NodeGID            string
	DiscountType       string
	Title              string
	Status             string
	StartsAt           string
	EndsAt             string
	UpdatedAt          string
	rawProviderJSON    json.RawMessage
	rawProviderPayload map[string]any
}

type shopifyMarketingActivityEdge struct {
	Cursor string                          `json:"cursor"`
	Node   shopifyGraphQLMarketingActivity `json:"node"`
}

type shopifyMarketingActivityConnection struct {
	Edges    []shopifyMarketingActivityEdge `json:"edges"`
	PageInfo shopifyGraphQLPageInfo         `json:"pageInfo"`
}

type shopifyGraphQLMarketingActivity struct {
	ID                 string `json:"id"`
	Title              string `json:"title"`
	Status             string `json:"status"`
	UpdatedAt          string `json:"updatedAt"`
	MarketingChannel   string `json:"marketingChannel"`
	Tactic             string `json:"tactic"`
	rawProviderJSON    json.RawMessage
	rawProviderPayload map[string]any
}

func (activity *shopifyGraphQLMarketingActivity) UnmarshalJSON(data []byte) error {
	type decodedActivity shopifyGraphQLMarketingActivity
	var decoded decodedActivity
	raw, err := decodeProjection(data, &decoded)
	if err != nil {
		return err
	}
	*activity = shopifyGraphQLMarketingActivity(decoded)
	activity.rawProviderJSON = append(json.RawMessage(nil), data...)
	activity.rawProviderPayload = raw
	return nil
}

type shopifyCustomerPage struct {
	Customers     []shopifyGraphQLCustomer
	RequestCursor string
	NextCursor    string
	Complete      bool
}

const projectionPageEnd = `
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}`

const discountFields = `
            title
            status
            startsAt
            endsAt
            updatedAt
          }`

const tier1CustomersDocument = `query Tier1Customers($first: Int!, $after: String, $query: String!, $reverse: Boolean!, $sortKey: CustomerSortKeys!) {
  customers(first: $first, after: $after, query: $query, reverse: $reverse, sortKey: $sortKey) {
    edges {
      cursor
      node {
        id
        displayName
        firstName
        lastName
        email
        phone
        createdAt
        updatedAt
        tags
        state
        verifiedEmail
        defaultAddress {
          id
          firstName
          lastName
          name
          company
          address1
          address2
          city
          province
          provinceCode
          country
          countryCodeV2
          zip
          phone
        }
        addresses {
          id
          firstName
          lastName
          name
          company
          address1
          address2
          city
          province
          provinceCode
          country
          countryCodeV2
          zip
          phone
        }
      }
    }` + projectionPageEnd

func fetchCustomersSince(ctx context.Context, state *shopifyState, since time.Time, mode shopifySyncMode) ([]shopifyGraphQLCustomer, shopifySourceRequest, time.Time, error) {
	scan := snapshotRequest(state, since, mode, "Tier1Customers", tier1CustomersDocument, "UPDATED_AT")
	return scanProjection(ctx, state, scan, "customers",
		func(page *shopifyCustomerConnection, rows *projectionRows[shopifyGraphQLCustomer]) shopifyGraphQLPageInfo {
			for _, edge := range page.Edges {
				rows.add(edge.Node, edge.Node.ID, edge.Node.UpdatedAt)
			}
			return page.PageInfo
		})
}

type projectionRows[T any] struct {
	items      []T
	localSince time.Time
	latest     time.Time
}

func (rows *projectionRows[T]) observe(value string) bool {
	updated := parseShopifyUpdatedAt(value)
	if !updated.IsZero() && updated.After(rows.latest) {
		rows.latest = updated
	}
	return rows.localSince.IsZero() || (!updated.IsZero() && updated.After(rows.localSince))
}

func (rows *projectionRows[T]) add(item T, id, updatedAt string) {
	if strings.TrimSpace(id) != "" && rows.observe(updatedAt) {
		rows.items = append(rows.items, item)
	}
}

type projectionScan struct {
	operation  string
	document   string
	query      string
	sortKey    string
	localSince time.Time
	request    shopifySourceRequest
}

func projectionRequest(state *shopifyState, operation, document, query, sortKey string) projectionScan {
	request := shopifySourceRequest{
		APIBaseURL: fmt.Sprintf(defaultShopifyBaseURL, state.ShopDomain, state.APIVersion),
		Path:       shopifyGraphQLProjectionPath,
		Request: map[string]any{
			"operation":   operation,
			"document":    document,
			"query":       query,
			"reverse":     false,
			"page_size":   shopifyGraphQLPageSize,
			"api_version": state.APIVersion,
		},
	}
	if sortKey != "" {
		request.Request["sortKey"] = sortKey
	}
	return projectionScan{
		operation: operation,
		document:  document,
		query:     query,
		sortKey:   sortKey,
		request:   request,
	}
}

// Monitor searches can miss tag, title and inventory level changes.
// Scan the snapshot and compare timestamps locally for those families.
func snapshotRequest(state *shopifyState, since time.Time, mode shopifySyncMode, operation, document, sortKey string) projectionScan {
	query := shopifyUpdatedSinceFilter(since)
	var localSince time.Time
	if mode == shopifySyncModeMonitor {
		query = ""
		localSince = since.UTC()
	}
	scan := projectionRequest(state, operation, document, query, sortKey)
	scan.localSince = localSince
	request := scan.request
	request.Request["query"] = emptyToNil(query)
	request.Request["cursor_since"] = since.UTC().Format(time.RFC3339)
	request.Request["local_snapshot_scan"] = mode == shopifySyncModeMonitor
	return scan
}

func projectionVariables(query, after, sortKey string) map[string]any {
	variables := map[string]any{
		"first":   shopifyGraphQLPageSize,
		"after":   emptyToNil(after),
		"query":   query,
		"reverse": false,
	}
	if sortKey != "" {
		variables["sortKey"] = sortKey
	}
	return variables
}

func scanProjection[Page, T any](
	ctx context.Context, state *shopifyState, scan projectionScan, field string,
	collect func(*Page, *projectionRows[T]) shopifyGraphQLPageInfo,
) ([]T, shopifySourceRequest, time.Time, error) {
	rows := projectionRows[T]{items: make([]T, 0, shopifyGraphQLPageSize), localSince: scan.localSince}
	err := walkProjection(field, func(after string) (shopifyGraphQLPageInfo, error) {
		variables := projectionVariables(scan.query, after, scan.sortKey)
		if field == "products" {
			variables["savedSearchId"] = nil
		}
		page, err := projectionPage[Page](ctx, state, scan.document, variables, scan.operation, field)
		if err != nil {
			return shopifyGraphQLPageInfo{}, err
		}
		return collect(page, &rows), nil
	})
	if err != nil {
		return nil, scan.request, time.Time{}, err
	}
	return rows.items, scan.request, rows.latest, nil
}

func walkProjection(field string, read func(string) (shopifyGraphQLPageInfo, error)) error {
	seen := make(map[string]struct{})
	after := ""
	for len(seen) < maxProjectionPages {
		info, err := read(after)
		if err != nil {
			return err
		}
		if !info.HasNextPage {
			return nil
		}
		after = strings.TrimSpace(info.EndCursor)
		if after == "" {
			return fmt.Errorf("Shopify %s missing next cursor", field)
		}
		if _, repeated := seen[after]; repeated {
			return fmt.Errorf("Shopify %s repeated cursor", field)
		}
		seen[after] = struct{}{}
	}
	return fmt.Errorf("Shopify %s exceeded %d pages", field, maxProjectionPages)
}

func fetchCustomerPage(ctx context.Context, state *shopifyState, query string, after string) (shopifyCustomerPage, error) {
	variables := projectionVariables(query, after, "UPDATED_AT")
	connection, err := projectionPage[shopifyCustomerConnection](ctx, state, tier1CustomersDocument, variables, "Tier1Customers", "customers")
	if err != nil {
		return shopifyCustomerPage{}, err
	}
	customers := make([]shopifyGraphQLCustomer, 0, len(connection.Edges))
	for _, edge := range connection.Edges {
		if strings.TrimSpace(edge.Node.ID) == "" {
			continue
		}
		customers = append(customers, edge.Node)
	}
	nextCursor := strings.TrimSpace(connection.PageInfo.EndCursor)
	complete := !connection.PageInfo.HasNextPage
	if !complete && nextCursor == "" {
		return shopifyCustomerPage{}, fmt.Errorf("Shopify customers missing next cursor")
	}
	if complete {
		nextCursor = ""
	}
	return shopifyCustomerPage{
		Customers:     customers,
		RequestCursor: strings.TrimSpace(after),
		NextCursor:    nextCursor,
		Complete:      complete,
	}, nil
}

func projectionPage[T any](ctx context.Context, state *shopifyState, document string, variables map[string]any, operation, field string) (*T, error) {
	// Include token acquisition, governor wait and body read even with an injected client.
	ctx, cancel := context.WithTimeout(ctx, defaultHTTPTimeout)
	defer cancel()
	response, err := executeShopifyGraphQL(ctx, state, document, variables, operation)
	if err != nil {
		return nil, err
	}
	switch operation {
	case "Tier1Inventory", "Tier1CodeDiscounts", "Tier1AutomaticDiscounts":
		// Check every node before filtering. A missing level may be the only change.
		connection, _ := response.Data[field].(map[string]any)
		edges, _ := connection["edges"].([]any)
		if err := validateTier1Edges(field, edges); err != nil {
			return nil, err
		}
	}
	return decodeGraphQLField[T](response, field)
}

func validateTier1Edges(field string, edges []any) error {
	for i, value := range edges {
		edge, _ := value.(map[string]any)
		node, _ := edge["node"].(map[string]any)
		id, _ := node["id"].(string)
		if strings.TrimSpace(id) == "" {
			return fmt.Errorf("Shopify %s.edges[%d].node.id must be a nonblank string", field, i)
		}
		if field != "inventoryItems" {
			continue
		}
		levels, _ := node["inventoryLevels"].(map[string]any)
		levelEdges, ok := levels["edges"].([]any)
		if !ok || levelEdges == nil {
			return fmt.Errorf("Shopify inventory item %s inventoryLevels.edges must be an array", id)
		}
		if len(levelEdges) > shopifyInventoryLevelLimit {
			return fmt.Errorf("Shopify inventory item %s has more than %d inventory levels", id, shopifyInventoryLevelLimit)
		}
		if err := validateInventoryEdgeIDs(id, "inventoryLevels", levelEdges); err != nil {
			return err
		}
	}
	return nil
}

func fetchProductsSince(ctx context.Context, state *shopifyState, since time.Time, mode shopifySyncMode) ([]shopifyGraphQLProduct, shopifySourceRequest, time.Time, error) {
	document := `query Tier1Products($first: Int!, $after: String, $query: String!, $reverse: Boolean!, $sortKey: ProductSortKeys!, $savedSearchId: ID) {
  products(first: $first, after: $after, query: $query, reverse: $reverse, sortKey: $sortKey, savedSearchId: $savedSearchId) {
    edges {
      cursor
      node {
        id
        title
        handle
        updatedAt
        tags
        status
        vendor
        productType
      }
    }` + projectionPageEnd
	scan := snapshotRequest(state, since, mode, "Tier1Products", document, "UPDATED_AT")
	return scanProjection(ctx, state, scan, "products",
		func(page *shopifyProductConnection, rows *projectionRows[shopifyGraphQLProduct]) shopifyGraphQLPageInfo {
			for _, edge := range page.Edges {
				rows.add(edge.Node, edge.Node.ID, edge.Node.UpdatedAt)
			}
			return page.PageInfo
		})
}

func fetchCollectionsSince(ctx context.Context, state *shopifyState, since time.Time, mode shopifySyncMode) ([]shopifyGraphQLCollection, shopifySourceRequest, time.Time, error) {
	document := `query Tier1Collections($first: Int!, $after: String, $query: String!, $reverse: Boolean!, $sortKey: CollectionSortKeys!) {
  collections(first: $first, after: $after, query: $query, reverse: $reverse, sortKey: $sortKey) {
    edges {
      cursor
      node {
        id
        title
        handle
        updatedAt
        templateSuffix
        productsCount {
          count
        }
        ruleSet {
          appliedDisjunctively
          rules {
            column
            relation
            condition
          }
        }
      }
    }` + projectionPageEnd
	scan := snapshotRequest(state, since, mode, "Tier1Collections", document, "UPDATED_AT")
	return scanProjection(ctx, state, scan, "collections",
		func(page *shopifyCollectionConnection, rows *projectionRows[shopifyGraphQLCollection]) shopifyGraphQLPageInfo {
			for _, edge := range page.Edges {
				rows.add(edge.Node, edge.Node.ID, edge.Node.UpdatedAt)
			}
			return page.PageInfo
		})
}

func fetchInventoryItemsSince(ctx context.Context, state *shopifyState, since time.Time, mode shopifySyncMode) ([]shopifyGraphQLInventoryItem, shopifySourceRequest, time.Time, error) {
	document := fmt.Sprintf(`query Tier1Inventory($first: Int!, $after: String, $query: String!, $reverse: Boolean!) {
  inventoryItems(first: $first, after: $after, query: $query, reverse: $reverse) {
    edges {
      cursor
      node {
        id
        sku
        updatedAt
        tracked
        inventoryLevels(first: %d) {
          edges {
            node {
              id
              updatedAt
              location {
                id
                name
              }
              quantities(names: ["available"]) {
                name
                quantity
              }
            }
          }
        }
      }
    }`, shopifyInventoryLevelLimit+1) + projectionPageEnd
	scan := snapshotRequest(state, since, mode, "Tier1Inventory", document, "")
	return scanProjection(ctx, state, scan, "inventoryItems",
		func(page *shopifyInventoryItemConnection, rows *projectionRows[shopifyGraphQLInventoryItem]) shopifyGraphQLPageInfo {
			for _, edge := range page.Edges {
				item := edge.Node
				include := rows.observe(item.UpdatedAt)
				for _, level := range item.InventoryLevels.Edges {
					if rows.observe(level.Node.UpdatedAt) {
						include = true
					}
				}
				if include {
					rows.items = append(rows.items, item)
				}
			}
			return page.PageInfo
		})
}

func fetchFulfillmentOrdersSince(ctx context.Context, state *shopifyState, since time.Time) ([]shopifyGraphQLFulfillmentOrder, shopifySourceRequest, time.Time, error) {
	document := `query Tier1Fulfillments($first: Int!, $after: String, $query: String!, $reverse: Boolean!, $sortKey: FulfillmentOrderSortKeys!) {
  fulfillmentOrders(first: $first, after: $after, query: $query, reverse: $reverse, sortKey: $sortKey) {
    edges {
      cursor
      node {
        id
        updatedAt
        status
        requestStatus
        fulfillAt
        orderName
        orderId
      }
    }` + projectionPageEnd
	scan := projectionRequest(state, "Tier1Fulfillments", document, shopifyUpdatedSinceFilter(since), "UPDATED_AT")
	return scanProjection(ctx, state, scan, "fulfillmentOrders",
		func(page *shopifyFulfillmentOrderConnection, rows *projectionRows[shopifyGraphQLFulfillmentOrder]) shopifyGraphQLPageInfo {
			for _, edge := range page.Edges {
				rows.add(edge.Node, edge.Node.ID, edge.Node.UpdatedAt)
			}
			return page.PageInfo
		})
}

func fetchDiscountsSince(ctx context.Context, state *shopifyState, since time.Time) ([]shopifyGraphQLDiscountRecord, shopifySourceRequest, time.Time, error) {
	codeDocument := `query Tier1CodeDiscounts($first: Int!, $after: String, $query: String!, $reverse: Boolean!, $sortKey: CodeDiscountSortKeys!) {
  codeDiscountNodes(first: $first, after: $after, query: $query, reverse: $reverse, sortKey: $sortKey) {
    edges {
      cursor
      node {
        id
        events(first: 1) {
          edges {
            node {
              createdAt
            }
          }
        }
        codeDiscount {
          __typename
          ... on DiscountCodeBasic {` + discountFields + `
          ... on DiscountCodeBxgy {` + discountFields + `
          ... on DiscountCodeFreeShipping {` + discountFields + `
          ... on DiscountCodeApp {` + discountFields + `
        }
      }
    }` + projectionPageEnd
	autoDocument := `query Tier1AutomaticDiscounts($first: Int!, $after: String, $query: String!, $reverse: Boolean!) {
  automaticDiscountNodes(first: $first, after: $after, query: $query, reverse: $reverse) {
    edges {
      cursor
      node {
        id
        events(first: 1) {
          edges {
            node {
              createdAt
            }
          }
        }
        automaticDiscount {
          __typename
          ... on DiscountAutomaticBasic {` + discountFields + `
          ... on DiscountAutomaticBxgy {` + discountFields + `
          ... on DiscountAutomaticFreeShipping {` + discountFields + `
          ... on DiscountAutomaticApp {` + discountFields + `
        }
      }
    }` + projectionPageEnd
	query := shopifyUpdatedSinceFilter(since)
	sourceRequest := shopifySourceRequest{
		APIBaseURL: fmt.Sprintf(defaultShopifyBaseURL, state.ShopDomain, state.APIVersion),
		Path:       shopifyGraphQLProjectionPath,
		Request: map[string]any{
			"operations":  []string{"Tier1CodeDiscounts", "Tier1AutomaticDiscounts"},
			"query":       query,
			"api_version": state.APIVersion,
		},
	}

	rows := projectionRows[shopifyGraphQLDiscountRecord]{items: make([]shopifyGraphQLDiscountRecord, 0, 32)}
	addDiscount := func(id string, details shopifyGraphQLDiscountDetails, events shopifyDiscountEventConnection, raw json.RawMessage, payload map[string]any) {
		updatedAt := discountUpdatedAt(details.UpdatedAt, events, details.StartsAt, details.EndsAt)
		rows.add(shopifyGraphQLDiscountRecord{
			NodeGID:            id,
			DiscountType:       details.TypeName,
			Title:              details.Title,
			Status:             details.Status,
			StartsAt:           details.StartsAt,
			EndsAt:             details.EndsAt,
			UpdatedAt:          updatedAt,
			rawProviderJSON:    raw,
			rawProviderPayload: payload,
		}, id, updatedAt)
	}
	if err := walkProjection("codeDiscountNodes", func(codeAfter string) (shopifyGraphQLPageInfo, error) {
		variables := projectionVariables(query, codeAfter, "UPDATED_AT")
		connection, err := projectionPage[shopifyCodeDiscountNodeConnection](ctx, state, codeDocument, variables, "Tier1CodeDiscounts", "codeDiscountNodes")
		if err != nil {
			return shopifyGraphQLPageInfo{}, err
		}
		for _, edge := range connection.Edges {
			node := edge.Node
			addDiscount(node.ID, node.CodeDiscount, node.Events, node.rawProviderJSON, node.rawProviderPayload)
		}
		return connection.PageInfo, nil
	}); err != nil {
		return nil, sourceRequest, time.Time{}, err
	}
	if err := walkProjection("automaticDiscountNodes", func(autoAfter string) (shopifyGraphQLPageInfo, error) {
		variables := projectionVariables(query, autoAfter, "")
		connection, err := projectionPage[shopifyAutomaticDiscountNodeConnection](ctx, state, autoDocument, variables, "Tier1AutomaticDiscounts", "automaticDiscountNodes")
		if err != nil {
			return shopifyGraphQLPageInfo{}, err
		}
		for _, edge := range connection.Edges {
			node := edge.Node
			addDiscount(node.ID, node.AutomaticDiscount, node.Events, node.rawProviderJSON, node.rawProviderPayload)
		}
		return connection.PageInfo, nil
	}); err != nil {
		return nil, sourceRequest, time.Time{}, err
	}
	return rows.items, sourceRequest, rows.latest, nil
}

func fetchMarketingActivitiesSince(ctx context.Context, state *shopifyState, since time.Time) ([]shopifyGraphQLMarketingActivity, shopifySourceRequest, time.Time, error) {
	document := `query Tier1Marketing($first: Int!, $after: String, $query: String!, $reverse: Boolean!, $sortKey: MarketingActivitySortKeys!) {
  marketingActivities(first: $first, after: $after, query: $query, reverse: $reverse, sortKey: $sortKey) {
    edges {
      cursor
      node {
        id
        title
        status
        updatedAt
        marketingChannel
        tactic
      }
    }` + projectionPageEnd
	// Marketing supports ID sorting only. The query controls freshness.
	scan := projectionRequest(state, "Tier1Marketing", document, shopifyUpdatedSinceFilter(since), "ID")
	return scanProjection(ctx, state, scan, "marketingActivities",
		func(page *shopifyMarketingActivityConnection, rows *projectionRows[shopifyGraphQLMarketingActivity]) shopifyGraphQLPageInfo {
			for _, edge := range page.Edges {
				rows.add(edge.Node, edge.Node.ID, edge.Node.UpdatedAt)
			}
			return page.PageInfo
		})
}

func projectionRecord(
	state *shopifyState, sourceRequest shopifySourceRequest, connectionID, threadID, threadName string,
	family, containerName, grain, logicalRowID, fingerprint string, providerIDs, row map[string]any,
	externalID string, timestamp int64, content string, payload map[string]any,
) nexadapter.AdapterInboundRecord {
	return nexadapter.AdapterInboundRecord{
		Operation: "record.ingest",
		Routing: nexadapter.AdapterInboundRouting{
			Adapter:       platformID,
			Platform:      platformID,
			ConnectionID:  connectionID,
			SenderID:      state.ShopDomain,
			SenderName:    "Shopify",
			ReceiverID:    connectionID,
			SpaceID:       state.ShopDomain,
			SpaceName:     state.ShopDomain,
			ContainerKind: "group",
			ContainerID:   family,
			ContainerName: containerName,
			ThreadID:      threadID,
			ThreadName:    threadName,
			Metadata: map[string]any{
				"family":      family,
				"grain":       grain,
				"shop_domain": state.ShopDomain,
				"api_path":    sourceRequest.Path,
			},
		},
		Payload: nexadapter.AdapterInboundPayload{
			ExternalRecordID: externalID,
			Timestamp:        timestamp,
			Content:          content,
			ContentType:      "text",
			Payload:          payload,
			Metadata: map[string]any{
				"connection_id":               connectionID,
				"adapter_id":                  platformID,
				"family":                      family,
				"logical_row_id":              logicalRowID,
				"snapshot_fingerprint_sha256": fingerprint,
				"provider_ids":                providerIDs,
				"row":                         row,
				"bridge_attributes":           map[string]any{},
				"source_request":              sourceRequest.metadata(),
			},
		},
	}
}

func projectionIDs(state *shopifyState, family, rawGID string) (string, string) {
	connectionID, err := nexadapter.RequireConnection(state.ConnectionID)
	if err != nil {
		nexadapter.LogError("shopify %s build: %v", family, err)
		return "", ""
	}
	return connectionID, strings.TrimSpace(rawGID)
}

func buildCustomerRecord(state *shopifyState, customer shopifyGraphQLCustomer, sourceRequest shopifySourceRequest) (record nexadapter.AdapterInboundRecord) {
	defer func() { record = bindShopifyImmutableRecord(state, record) }()
	connectionID, customerGID := projectionIDs(state, "customer", customer.ID)
	if customerGID == "" {
		return nexadapter.AdapterInboundRecord{}
	}
	customerID := shopifyGIDIdentityToken(customerGID)
	row := normalizedCustomerRow(state.ShopDomain, customer)
	fingerprint := snapshotFingerprint(providerSnapshotInput(customer.rawProviderPayload, row))
	logicalRowID := fmt.Sprintf("%s:%s", state.ShopDomain, customerGID)
	threadID := fmt.Sprintf("%s:customer:%s", state.ShopDomain, customerID)
	threadName := firstNonBlank(customer.DisplayName, customer.Email, customerID)
	providerIDs := map[string]any{
		"shop_domain":  state.ShopDomain,
		"customer_gid": customerGID,
		"customer_id":  emptyToNil(shopifyNumericGID(customerGID)),
	}

	return projectionRecord(
		state, sourceRequest, connectionID, threadID, threadName,
		"customer", "Customers", "customer", logicalRowID, fingerprint, providerIDs, row,
		fmt.Sprintf("%s:%s:customer:%s:%s", platformID, nexadapter.SafeIDToken(connectionID), customerID, fingerprint),
		shopifyUpdatedAtOrNow(customer.UpdatedAt).UnixMilli(),
		fmt.Sprintf("customer %s email=%s state=%s", threadName, firstNonBlank(customer.Email, "unknown"), firstNonBlank(customer.State, "unknown")),
		providerPayloadEnvelope(customer.rawProviderJSON, customer.rawProviderPayload, customer),
	)
}

func buildProductRecord(state *shopifyState, product shopifyGraphQLProduct, sourceRequest shopifySourceRequest) (record nexadapter.AdapterInboundRecord) {
	defer func() { record = bindShopifyImmutableRecord(state, record) }()
	connectionID, productGID := projectionIDs(state, "product", product.ID)
	if productGID == "" {
		return nexadapter.AdapterInboundRecord{}
	}
	productID := shopifyGIDIdentityToken(productGID)
	row := normalizedProductRow(state.ShopDomain, product)
	fingerprint := snapshotFingerprint(providerSnapshotInput(product.rawProviderPayload, row))
	logicalRowID := fmt.Sprintf("%s:%s", state.ShopDomain, productGID)
	threadID := fmt.Sprintf("%s:product:%s", state.ShopDomain, productID)
	threadName := firstNonBlank(product.Title, product.Handle, productID)
	providerIDs := map[string]any{
		"shop_domain":    state.ShopDomain,
		"product_gid":    productGID,
		"product_id":     emptyToNil(shopifyNumericGID(productGID)),
		"product_handle": emptyToNil(product.Handle),
	}

	return projectionRecord(
		state, sourceRequest, connectionID, threadID, threadName,
		"product", "Products", "product", logicalRowID, fingerprint, providerIDs, row,
		fmt.Sprintf("%s:%s:product:%s:%s", platformID, nexadapter.SafeIDToken(connectionID), productID, fingerprint),
		shopifyUpdatedAtOrNow(product.UpdatedAt).UnixMilli(),
		fmt.Sprintf("product %s handle=%s status=%s", threadName, firstNonBlank(product.Handle, "unknown"), firstNonBlank(product.Status, "unknown")),
		providerPayloadEnvelope(product.rawProviderJSON, product.rawProviderPayload, product),
	)
}

func buildCollectionRecord(state *shopifyState, collection shopifyGraphQLCollection, sourceRequest shopifySourceRequest) (record nexadapter.AdapterInboundRecord) {
	defer func() { record = bindShopifyImmutableRecord(state, record) }()
	connectionID, collectionGID := projectionIDs(state, "collection", collection.ID)
	if collectionGID == "" {
		return nexadapter.AdapterInboundRecord{}
	}
	collectionID := shopifyGIDIdentityToken(collectionGID)
	row := normalizedCollectionRow(state.ShopDomain, collection)
	fingerprint := snapshotFingerprint(providerSnapshotInput(collection.rawProviderPayload, row))
	logicalRowID := fmt.Sprintf("%s:%s", state.ShopDomain, collectionGID)
	threadID := fmt.Sprintf("%s:collection:%s", state.ShopDomain, collectionID)
	threadName := firstNonBlank(collection.Title, collection.Handle, collectionID)
	providerIDs := map[string]any{
		"shop_domain":       state.ShopDomain,
		"collection_gid":    collectionGID,
		"collection_id":     emptyToNil(shopifyNumericGID(collectionGID)),
		"collection_handle": emptyToNil(collection.Handle),
	}

	return projectionRecord(
		state, sourceRequest, connectionID, threadID, threadName,
		"collection", "Collections", "collection", logicalRowID, fingerprint, providerIDs, row,
		fmt.Sprintf("%s:%s:collection:%s:%s", platformID, nexadapter.SafeIDToken(connectionID), collectionID, fingerprint),
		shopifyUpdatedAtOrNow(collection.UpdatedAt).UnixMilli(),
		fmt.Sprintf("collection %s handle=%s products=%d", threadName, firstNonBlank(collection.Handle, "unknown"), collection.ProductsCount.Count),
		providerPayloadEnvelope(collection.rawProviderJSON, collection.rawProviderPayload, collection),
	)
}

func buildInventoryRecords(state *shopifyState, item shopifyGraphQLInventoryItem, sourceRequest shopifySourceRequest) (records []nexadapter.AdapterInboundRecord) {
	defer func() {
		for index := range records {
			records[index] = bindShopifyImmutableRecord(state, records[index])
		}
	}()
	// Lease boundaries stay on the capture, never in the stock snapshot.
	sourceRequest.Request = maps.Clone(sourceRequest.Request)
	delete(sourceRequest.Request, "request_since")
	delete(sourceRequest.Request, "window_through")
	connectionID, itemGID := projectionIDs(state, "inventory", item.ID)
	if itemGID == "" {
		return nil
	}
	itemID := shopifyGIDIdentityToken(itemGID)
	threadID := fmt.Sprintf("%s:inventory:%s", state.ShopDomain, itemID)
	threadName := firstNonBlank(item.SKU, itemID)
	variantGIDs := make([]string, 0, len(item.Variants.Edges))
	variantIDs := make([]string, 0, len(item.Variants.Edges))
	for _, variantEdge := range item.Variants.Edges {
		variantGID := strings.TrimSpace(variantEdge.Node.ID)
		if variantGID == "" {
			continue
		}
		variantGIDs = append(variantGIDs, variantGID)
		if variantID := shopifyNumericGID(variantGID); variantID != "" {
			variantIDs = append(variantIDs, variantID)
		}
	}
	records = make([]nexadapter.AdapterInboundRecord, 0, len(item.InventoryLevels.Edges))
	for _, levelEdge := range item.InventoryLevels.Edges {
		level := levelEdge.Node
		levelGID := strings.TrimSpace(level.ID)
		if levelGID == "" {
			continue
		}
		at := firstParsedTime(level.UpdatedAt, item.UpdatedAt)
		if at.IsZero() {
			at = time.UnixMilli(0)
		}
		row := normalizedInventoryRow(state.ShopDomain, item, level)
		fingerprint := snapshotFingerprint(providerSnapshotInput(item.rawProviderPayload, row))
		logicalRowID := fmt.Sprintf("%s:%s:%s", state.ShopDomain, itemGID, levelGID)
		providerIDs := map[string]any{
			"shop_domain":         state.ShopDomain,
			"inventory_item_gid":  itemGID,
			"inventory_item_id":   emptyToNil(shopifyNumericGID(itemGID)),
			"inventory_level_gid": levelGID,
			"location_gid":        emptyToNil(level.Location.ID),
			"location_id":         emptyToNil(shopifyNumericGID(level.Location.ID)),
			"variant_gids":        variantGIDs,
			"variant_ids":         variantIDs,
		}
		record := projectionRecord(
			state, sourceRequest, connectionID, threadID, threadName,
			"inventory", "Inventory", "inventory_item+inventory_level", logicalRowID, fingerprint, providerIDs, row,
			fmt.Sprintf("%s:%s:inventory:%s:%s:%s", platformID, nexadapter.SafeIDToken(connectionID), itemID, nexadapter.SafeIDToken(levelGID), fingerprint),
			at.UnixMilli(),
			fmt.Sprintf("inventory item=%s location=%s available=%d tracked=%t", threadName, firstNonBlank(level.Location.Name, "unknown"), inventoryQuantity(level, "available"), item.Tracked),
			providerPayloadEnvelope(item.rawProviderJSON, item.rawProviderPayload, item),
		)
		records = append(records, record)
	}
	return records
}

func buildFulfillmentRecord(state *shopifyState, fulfillment shopifyGraphQLFulfillmentOrder, sourceRequest shopifySourceRequest) (record nexadapter.AdapterInboundRecord) {
	defer func() { record = bindShopifyImmutableRecord(state, record) }()
	connectionID, fulfillmentGID := projectionIDs(state, "fulfillment", fulfillment.ID)
	if fulfillmentGID == "" {
		return nexadapter.AdapterInboundRecord{}
	}
	fulfillmentID := shopifyGIDIdentityToken(fulfillmentGID)
	row := normalizedFulfillmentRow(state.ShopDomain, fulfillment)
	fingerprint := snapshotFingerprint(providerSnapshotInput(fulfillment.rawProviderPayload, row))
	logicalRowID := fmt.Sprintf("%s:%s", state.ShopDomain, fulfillmentGID)
	threadID := fmt.Sprintf("%s:fulfillment:%s", state.ShopDomain, fulfillmentID)
	threadName := firstNonBlank(fulfillment.OrderName, fulfillmentID)
	providerIDs := map[string]any{
		"shop_domain":           state.ShopDomain,
		"fulfillment_order_gid": fulfillmentGID,
		"fulfillment_order_id":  emptyToNil(shopifyNumericGID(fulfillmentGID)),
		"order_gid":             emptyToNil(fulfillment.OrderID),
		"order_id":              emptyToNil(shopifyNumericGID(fulfillment.OrderID)),
	}

	return projectionRecord(
		state, sourceRequest, connectionID, threadID, threadName,
		"fulfillment", "Fulfillments", "fulfillment_order", logicalRowID, fingerprint, providerIDs, row,
		fmt.Sprintf("%s:%s:fulfillment:%s:%s", platformID, nexadapter.SafeIDToken(connectionID), fulfillmentID, fingerprint),
		shopifyUpdatedAtOrNow(fulfillment.UpdatedAt).UnixMilli(),
		fmt.Sprintf("fulfillment %s status=%s request_status=%s", threadName, firstNonBlank(fulfillment.Status, "unknown"), firstNonBlank(fulfillment.RequestStatus, "unknown")),
		providerPayloadEnvelope(fulfillment.rawProviderJSON, fulfillment.rawProviderPayload, fulfillment),
	)
}

func buildDiscountRecord(state *shopifyState, discount shopifyGraphQLDiscountRecord, sourceRequest shopifySourceRequest) (record nexadapter.AdapterInboundRecord) {
	defer func() { record = bindShopifyImmutableRecord(state, record) }()
	connectionID, discountGID := projectionIDs(state, "discount", discount.NodeGID)
	if discountGID == "" {
		return nexadapter.AdapterInboundRecord{}
	}
	discountID := shopifyGIDIdentityToken(discountGID)
	row := normalizedDiscountRow(state.ShopDomain, discount)
	fingerprint := snapshotFingerprint(providerSnapshotInput(discount.rawProviderPayload, row))
	logicalRowID := fmt.Sprintf("%s:%s", state.ShopDomain, discountGID)
	threadID := fmt.Sprintf("%s:discount:%s", state.ShopDomain, discountID)
	threadName := firstNonBlank(discount.Title, discountID)
	providerIDs := map[string]any{
		"shop_domain":   state.ShopDomain,
		"discount_gid":  discountGID,
		"discount_id":   emptyToNil(shopifyNumericGID(discountGID)),
		"discount_type": emptyToNil(discount.DiscountType),
	}

	return projectionRecord(
		state, sourceRequest, connectionID, threadID, threadName,
		"discount", "Discounts", "discount_node", logicalRowID, fingerprint, providerIDs, row,
		fmt.Sprintf("%s:%s:discount:%s:%s", platformID, nexadapter.SafeIDToken(connectionID), discountID, fingerprint),
		shopifyUpdatedAtOrNow(discount.UpdatedAt).UnixMilli(),
		fmt.Sprintf("discount %s status=%s class=%s", threadName, firstNonBlank(discount.Status, "unknown"), firstNonBlank(discount.DiscountType, "unknown")),
		providerPayloadEnvelope(discount.rawProviderJSON, discount.rawProviderPayload, discount),
	)
}

func buildMarketingRecord(state *shopifyState, activity shopifyGraphQLMarketingActivity, sourceRequest shopifySourceRequest) (record nexadapter.AdapterInboundRecord) {
	defer func() { record = bindShopifyImmutableRecord(state, record) }()
	connectionID, activityGID := projectionIDs(state, "marketing", activity.ID)
	if activityGID == "" {
		return nexadapter.AdapterInboundRecord{}
	}
	activityID := shopifyGIDIdentityToken(activityGID)
	row := normalizedMarketingRow(state.ShopDomain, activity)
	fingerprint := snapshotFingerprint(providerSnapshotInput(activity.rawProviderPayload, row))
	logicalRowID := fmt.Sprintf("%s:%s", state.ShopDomain, activityGID)
	threadID := fmt.Sprintf("%s:marketing:%s", state.ShopDomain, activityID)
	threadName := firstNonBlank(activity.Title, activityID)
	providerIDs := map[string]any{
		"shop_domain":      state.ShopDomain,
		"marketing_gid":    activityGID,
		"marketing_id":     emptyToNil(shopifyNumericGID(activityGID)),
		"marketing_tactic": emptyToNil(activity.Tactic),
	}

	return projectionRecord(
		state, sourceRequest, connectionID, threadID, threadName,
		"marketing", "Marketing", "marketing_activity", logicalRowID, fingerprint, providerIDs, row,
		fmt.Sprintf("%s:%s:marketing:%s:%s", platformID, nexadapter.SafeIDToken(connectionID), activityID, fingerprint),
		shopifyUpdatedAtOrNow(activity.UpdatedAt).UnixMilli(),
		fmt.Sprintf("marketing %s status=%s channel=%s tactic=%s", threadName, firstNonBlank(activity.Status, "unknown"), firstNonBlank(activity.MarketingChannel, "unknown"), firstNonBlank(activity.Tactic, "unknown")),
		providerPayloadEnvelope(activity.rawProviderJSON, activity.rawProviderPayload, activity),
	)
}

func normalizedCustomerRow(shopDomain string, customer shopifyGraphQLCustomer) map[string]any {
	addresses := make([]map[string]any, 0, len(customer.Addresses))
	for _, address := range customer.Addresses {
		addresses = append(addresses, normalizedGraphQLCustomerAddress(address))
	}
	row := map[string]any{
		"shop_domain":        shopDomain,
		"customer_gid":       customer.ID,
		"customer_id":        shopifyNumericGID(customer.ID),
		"display_name":       customer.DisplayName,
		"first_name":         customer.FirstName,
		"last_name":          customer.LastName,
		"email":              customer.Email,
		"phone":              customer.Phone,
		"created_at":         customer.CreatedAt,
		"updated_at":         customer.UpdatedAt,
		"state":              customer.State,
		"verified_email":     customer.VerifiedEmail,
		"tags":               customer.Tags,
		"default_address":    normalizedOptionalGraphQLCustomerAddress(customer.DefaultAddress),
		"addresses":          addresses,
		"addresses_complete": true,
	}
	return compactMap(row)
}

func normalizedOptionalGraphQLCustomerAddress(address *shopifyGraphQLCustomerAddress) any {
	if address == nil {
		return nil
	}
	return normalizedGraphQLCustomerAddress(*address)
}

func normalizedGraphQLCustomerAddress(address shopifyGraphQLCustomerAddress) map[string]any {
	return compactMap(map[string]any{
		"address_gid":   address.ID,
		"first_name":    address.FirstName,
		"last_name":     address.LastName,
		"name":          address.Name,
		"company":       address.Company,
		"address1":      address.Address1,
		"address2":      address.Address2,
		"city":          address.City,
		"province":      address.Province,
		"province_code": address.ProvinceCode,
		"country":       address.Country,
		"country_code":  address.CountryCodeV2,
		"zip":           address.Zip,
		"phone":         address.Phone,
	})
}

func normalizedProductRow(shopDomain string, product shopifyGraphQLProduct) map[string]any {
	row := map[string]any{
		"shop_domain":  shopDomain,
		"product_gid":  product.ID,
		"product_id":   shopifyNumericGID(product.ID),
		"title":        product.Title,
		"handle":       product.Handle,
		"updated_at":   product.UpdatedAt,
		"status":       product.Status,
		"vendor":       product.Vendor,
		"product_type": product.ProductType,
		"tags":         product.Tags,
	}
	return compactMap(row)
}

func normalizedCollectionRow(shopDomain string, collection shopifyGraphQLCollection) map[string]any {
	row := map[string]any{
		"shop_domain":     shopDomain,
		"collection_gid":  collection.ID,
		"collection_id":   shopifyNumericGID(collection.ID),
		"title":           collection.Title,
		"handle":          collection.Handle,
		"updated_at":      collection.UpdatedAt,
		"template_suffix": emptyToNil(collection.TemplateSuffix),
		"products_count":  collection.ProductsCount.Count,
		"rule_set":        normalizedCollectionRuleSet(collection.RuleSet),
	}
	return compactMap(row)
}

func normalizedCollectionRuleSet(ruleSet *shopifyGraphQLCollectionRuleSet) any {
	if ruleSet == nil {
		return nil
	}
	rules := make([]map[string]any, 0, len(ruleSet.Rules))
	for _, rule := range ruleSet.Rules {
		rules = append(rules, compactMap(map[string]any{
			"column":    rule.Column,
			"relation":  rule.Relation,
			"condition": rule.Condition,
		}))
	}
	return compactMap(map[string]any{
		"applied_disjunctively": ruleSet.AppliedDisjunctively,
		"rules":                 rules,
		"rule_count":            len(rules),
	})
}

func normalizedInventoryRow(shopDomain string, item shopifyGraphQLInventoryItem, level shopifyGraphQLInventoryLevel) map[string]any {
	variantBindings := make([]map[string]any, 0, len(item.Variants.Edges))
	for _, edge := range item.Variants.Edges {
		variantGID := strings.TrimSpace(edge.Node.ID)
		if variantGID == "" {
			continue
		}
		variantBindings = append(variantBindings, compactMap(map[string]any{
			"variant_gid":        variantGID,
			"variant_id":         shopifyNumericGID(variantGID),
			"inventory_policy":   strings.ToLower(strings.TrimSpace(edge.Node.InventoryPolicy)),
			"inventory_quantity": edge.Node.InventoryQuantity,
		}))
	}
	row := map[string]any{
		"shop_domain":         shopDomain,
		"inventory_item_gid":  item.ID,
		"inventory_item_id":   shopifyNumericGID(item.ID),
		"inventory_level_gid": level.ID,
		"sku":                 item.SKU,
		"tracked":             item.Tracked,
		"item_updated_at":     item.UpdatedAt,
		"level_updated_at":    level.UpdatedAt,
		"location_gid":        level.Location.ID,
		"location_id":         shopifyNumericGID(level.Location.ID),
		"location_name":       level.Location.Name,
		"available":           inventoryQuantity(level, "available"),
		"variant_bindings":    variantBindings,
	}
	return compactMap(row)
}

func normalizedFulfillmentRow(shopDomain string, fulfillment shopifyGraphQLFulfillmentOrder) map[string]any {
	row := map[string]any{
		"shop_domain":           shopDomain,
		"fulfillment_order_gid": fulfillment.ID,
		"fulfillment_order_id":  shopifyNumericGID(fulfillment.ID),
		"order_gid":             fulfillment.OrderID,
		"order_id":              shopifyNumericGID(fulfillment.OrderID),
		"order_name":            fulfillment.OrderName,
		"updated_at":            fulfillment.UpdatedAt,
		"status":                fulfillment.Status,
		"request_status":        fulfillment.RequestStatus,
		"fulfill_at":            fulfillment.FulfillAt,
	}
	return compactMap(row)
}

func normalizedDiscountRow(shopDomain string, discount shopifyGraphQLDiscountRecord) map[string]any {
	row := map[string]any{
		"shop_domain":   shopDomain,
		"discount_gid":  discount.NodeGID,
		"discount_id":   shopifyNumericGID(discount.NodeGID),
		"discount_type": discount.DiscountType,
		"title":         discount.Title,
		"status":        discount.Status,
		"starts_at":     discount.StartsAt,
		"ends_at":       discount.EndsAt,
		"updated_at":    discount.UpdatedAt,
	}
	return compactMap(row)
}

func normalizedMarketingRow(shopDomain string, activity shopifyGraphQLMarketingActivity) map[string]any {
	row := map[string]any{
		"shop_domain":       shopDomain,
		"marketing_gid":     activity.ID,
		"marketing_id":      shopifyNumericGID(activity.ID),
		"title":             activity.Title,
		"status":            activity.Status,
		"updated_at":        activity.UpdatedAt,
		"marketing_channel": activity.MarketingChannel,
		"tactic":            activity.Tactic,
	}
	return compactMap(row)
}

func decodeGraphQLField[T any](response *shopifyGraphQLResponse, field string) (*T, error) {
	value, ok := response.Data[field]
	if !ok {
		return nil, fmt.Errorf("Shopify graphql response missing field %q", field)
	}
	// Validate before typed decoding can turn missing or null completion into false.
	connection, ok := value.(map[string]any)
	if !ok || connection == nil {
		return nil, fmt.Errorf("Shopify graphql %s must be an object", field)
	}
	if edges, ok := connection["edges"].([]any); !ok || edges == nil {
		return nil, fmt.Errorf("Shopify graphql %s.edges must be an array", field)
	}
	pageInfo, ok := connection["pageInfo"].(map[string]any)
	if !ok || pageInfo == nil {
		return nil, fmt.Errorf("Shopify graphql %s.pageInfo must be an object", field)
	}
	if _, ok := pageInfo["hasNextPage"].(bool); !ok {
		return nil, fmt.Errorf("Shopify graphql %s.pageInfo.hasNextPage must be a boolean", field)
	}

	// Preserve provider bytes. Marshal only for fixtures that supply Data alone.
	body, ok := response.rawData[field]
	if !ok {
		var err error
		body, err = json.Marshal(connection)
		if err != nil {
			return nil, fmt.Errorf("marshal Shopify graphql %s field: %w", field, err)
		}
	}
	var parsed T
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, fmt.Errorf("decode Shopify graphql %s field: %w", field, err)
	}
	return &parsed, nil
}

func shopifyUpdatedSinceFilter(since time.Time) string {
	return fmt.Sprintf("updated_at:>='%s'", since.UTC().Format(time.RFC3339))
}

func shopifyUpdatedWindowFilter(since time.Time, through time.Time) string {
	return fmt.Sprintf(
		"updated_at:>='%s' updated_at:<='%s'",
		since.UTC().Format(time.RFC3339),
		through.UTC().Format(time.RFC3339),
	)
}

func shopifyUpdatedAtOrNow(value string) time.Time {
	if parsed := parseShopifyUpdatedAt(value); !parsed.IsZero() {
		return parsed
	}
	return time.Now().UTC()
}

func parseShopifyUpdatedAt(value string) time.Time {
	return firstParsedTime(value)
}

func inventoryQuantity(level shopifyGraphQLInventoryLevel, name string) int {
	for _, quantity := range level.Quantities {
		if strings.EqualFold(strings.TrimSpace(quantity.Name), strings.TrimSpace(name)) {
			return quantity.Quantity
		}
	}
	return 0
}

func discountUpdatedAt(updatedAt string, events shopifyDiscountEventConnection, startsAt string, endsAt string) string {
	_ = startsAt
	_ = endsAt
	latest := time.Time{}
	if parsed := parseShopifyUpdatedAt(updatedAt); !parsed.IsZero() {
		latest = parsed
	}
	for _, edge := range events.Edges {
		if parsed := parseShopifyUpdatedAt(edge.Node.CreatedAt); !parsed.IsZero() && parsed.After(latest) {
			latest = parsed
		}
	}
	if latest.IsZero() {
		return ""
	}
	return latest.UTC().Format(time.RFC3339)
}

func shopifyNumericGID(gid string) string {
	trimmed := strings.TrimSpace(gid)
	if trimmed == "" {
		return ""
	}
	last := strings.TrimSpace(trimmed[strings.LastIndex(trimmed, "/")+1:])
	if last == "" || strings.Contains(last, " ") {
		return ""
	}
	for _, ch := range last {
		if ch < '0' || ch > '9' {
			return ""
		}
	}
	return last
}

func shopifyGIDIdentityToken(gid string) string {
	if numeric := shopifyNumericGID(gid); numeric != "" {
		return numeric
	}
	return nexadapter.SafeIDToken(gid)
}
