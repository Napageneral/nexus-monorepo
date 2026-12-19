package main

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	nexadapter "github.com/nexus-project/adapter-sdk-go"
)

const (
	shopifyGraphQLProjectionPath = "/graphql.json"
	shopifyGraphQLPageSize       = 100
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
	document := tier1CustomersDocument
	query := shopifyUpdatedSinceFilter(since)
	localFilterSince := time.Time{}
	if mode == shopifySyncModeMonitor {
		// Shopify customer updated_at search did not reliably surface tag churn during live monitor proof.
		// Snapshot the current customer window and apply the updatedAt cursor locally instead.
		query = ""
		localFilterSince = since.UTC()
	}
	sourceRequest := shopifySourceRequest{
		APIBaseURL: fmt.Sprintf(defaultShopifyBaseURL, state.ShopDomain, state.APIVersion),
		Path:       shopifyGraphQLProjectionPath,
		Request: map[string]any{
			"operation":           "Tier1Customers",
			"document":            document,
			"query":               emptyToNil(query),
			"sortKey":             "UPDATED_AT",
			"reverse":             false,
			"page_size":           shopifyGraphQLPageSize,
			"api_version":         state.APIVersion,
			"cursor_since":        since.UTC().Format(time.RFC3339),
			"local_snapshot_scan": mode == shopifySyncModeMonitor,
		},
	}

	customers := make([]shopifyGraphQLCustomer, 0, shopifyGraphQLPageSize)
	latestUpdatedAt := time.Time{}
	after := ""

	for {
		page, err := fetchCustomerPage(ctx, state, query, after)
		if err != nil {
			return nil, sourceRequest, time.Time{}, err
		}
		for _, customer := range page.Customers {
			includeCustomer := localFilterSince.IsZero()
			if parsed := parseShopifyUpdatedAt(customer.UpdatedAt); !parsed.IsZero() {
				if parsed.After(latestUpdatedAt) {
					latestUpdatedAt = parsed
				}
				if !localFilterSince.IsZero() && parsed.After(localFilterSince) {
					includeCustomer = true
				}
			}
			if includeCustomer {
				customers = append(customers, customer)
			}
		}
		if page.Complete {
			break
		}
		after = page.NextCursor
	}

	return customers, sourceRequest, latestUpdatedAt, nil
}

func fetchCustomerPage(ctx context.Context, state *shopifyState, query string, after string) (shopifyCustomerPage, error) {
	variables := map[string]any{
		"first":   shopifyGraphQLPageSize,
		"after":   emptyToNil(after),
		"query":   query,
		"reverse": false,
		"sortKey": "UPDATED_AT",
	}
	response, err := executeShopifyGraphQL(ctx, state, tier1CustomersDocument, variables, "Tier1Customers")
	if err != nil {
		return shopifyCustomerPage{}, err
	}
	connection, err := decodeGraphQLField[shopifyCustomerConnection](response, "customers")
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
	complete := !connection.PageInfo.HasNextPage || nextCursor == ""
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
	response, err := executeShopifyGraphQL(ctx, state, document, variables, operation)
	if err != nil {
		return nil, err
	}
	return decodeGraphQLField[T](response, field)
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
	query := shopifyUpdatedSinceFilter(since)
	localFilterSince := time.Time{}
	if mode == shopifySyncModeMonitor {
		// Shopify product updated_at search did not reliably surface tag churn during live monitor proof.
		// Snapshot the current product window and apply updatedAt locally instead.
		query = ""
		localFilterSince = since.UTC()
	}
	sourceRequest := shopifySourceRequest{
		APIBaseURL: fmt.Sprintf(defaultShopifyBaseURL, state.ShopDomain, state.APIVersion),
		Path:       shopifyGraphQLProjectionPath,
		Request: map[string]any{
			"operation":           "Tier1Products",
			"document":            document,
			"query":               emptyToNil(query),
			"sortKey":             "UPDATED_AT",
			"reverse":             false,
			"page_size":           shopifyGraphQLPageSize,
			"api_version":         state.APIVersion,
			"cursor_since":        since.UTC().Format(time.RFC3339),
			"local_snapshot_scan": mode == shopifySyncModeMonitor,
		},
	}

	products := make([]shopifyGraphQLProduct, 0, shopifyGraphQLPageSize)
	latestUpdatedAt := time.Time{}
	after := ""

	for {
		variables := map[string]any{
			"first":         shopifyGraphQLPageSize,
			"after":         emptyToNil(after),
			"query":         query,
			"reverse":       false,
			"sortKey":       "UPDATED_AT",
			"savedSearchId": nil,
		}
		connection, err := projectionPage[shopifyProductConnection](ctx, state, document, variables, "Tier1Products", "products")
		if err != nil {
			return nil, sourceRequest, time.Time{}, err
		}
		for _, edge := range connection.Edges {
			product := edge.Node
			if strings.TrimSpace(product.ID) == "" {
				continue
			}
			includeProduct := localFilterSince.IsZero()
			if parsed := parseShopifyUpdatedAt(product.UpdatedAt); !parsed.IsZero() && parsed.After(latestUpdatedAt) {
				latestUpdatedAt = parsed
			}
			if !localFilterSince.IsZero() {
				if parsed := parseShopifyUpdatedAt(product.UpdatedAt); !parsed.IsZero() && parsed.After(localFilterSince) {
					includeProduct = true
				}
			}
			if includeProduct {
				products = append(products, product)
			}
		}
		if !connection.PageInfo.HasNextPage || strings.TrimSpace(connection.PageInfo.EndCursor) == "" {
			break
		}
		after = connection.PageInfo.EndCursor
	}

	return products, sourceRequest, latestUpdatedAt, nil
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
	query := shopifyUpdatedSinceFilter(since)
	localFilterSince := time.Time{}
	if mode == shopifySyncModeMonitor {
		// Shopify collection updated_at search did not reliably surface title changes during live monitor proof.
		// Snapshot the current collections window and apply the updatedAt cursor locally instead.
		query = ""
		localFilterSince = since.UTC()
	}
	sourceRequest := shopifySourceRequest{
		APIBaseURL: fmt.Sprintf(defaultShopifyBaseURL, state.ShopDomain, state.APIVersion),
		Path:       shopifyGraphQLProjectionPath,
		Request: map[string]any{
			"operation":           "Tier1Collections",
			"document":            document,
			"query":               emptyToNil(query),
			"sortKey":             "UPDATED_AT",
			"reverse":             false,
			"page_size":           shopifyGraphQLPageSize,
			"api_version":         state.APIVersion,
			"cursor_since":        since.UTC().Format(time.RFC3339),
			"local_snapshot_scan": mode == shopifySyncModeMonitor,
		},
	}

	collections := make([]shopifyGraphQLCollection, 0, shopifyGraphQLPageSize)
	latestUpdatedAt := time.Time{}
	after := ""

	for {
		variables := map[string]any{
			"first":   shopifyGraphQLPageSize,
			"after":   emptyToNil(after),
			"query":   query,
			"reverse": false,
			"sortKey": "UPDATED_AT",
		}
		connection, err := projectionPage[shopifyCollectionConnection](ctx, state, document, variables, "Tier1Collections", "collections")
		if err != nil {
			return nil, sourceRequest, time.Time{}, err
		}
		for _, edge := range connection.Edges {
			collection := edge.Node
			if strings.TrimSpace(collection.ID) == "" {
				continue
			}
			includeCollection := localFilterSince.IsZero()
			if parsed := parseShopifyUpdatedAt(collection.UpdatedAt); !parsed.IsZero() && parsed.After(latestUpdatedAt) {
				latestUpdatedAt = parsed
			}
			if !localFilterSince.IsZero() {
				if parsed := parseShopifyUpdatedAt(collection.UpdatedAt); !parsed.IsZero() && parsed.After(localFilterSince) {
					includeCollection = true
				}
			}
			if includeCollection {
				collections = append(collections, collection)
			}
		}
		if !connection.PageInfo.HasNextPage || strings.TrimSpace(connection.PageInfo.EndCursor) == "" {
			break
		}
		after = connection.PageInfo.EndCursor
	}

	return collections, sourceRequest, latestUpdatedAt, nil
}

func fetchInventoryItemsSince(ctx context.Context, state *shopifyState, since time.Time, mode shopifySyncMode) ([]shopifyGraphQLInventoryItem, shopifySourceRequest, time.Time, error) {
	document := `query Tier1Inventory($first: Int!, $after: String, $query: String!, $reverse: Boolean!) {
  inventoryItems(first: $first, after: $after, query: $query, reverse: $reverse) {
    edges {
      cursor
      node {
        id
        sku
        updatedAt
        tracked
        inventoryLevels(first: 20) {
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
    }` + projectionPageEnd
	query := shopifyUpdatedSinceFilter(since)
	localFilterSince := time.Time{}
	if mode == shopifySyncModeMonitor {
		// Shopify does not surface inventory level freshness through inventoryItems.updated_at
		// reliably enough for monitor use. Scan the current inventory snapshot and apply
		// the cursor locally against both item.updatedAt and inventoryLevel.updatedAt.
		query = ""
		localFilterSince = since.UTC()
	}
	sourceRequest := shopifySourceRequest{
		APIBaseURL: fmt.Sprintf(defaultShopifyBaseURL, state.ShopDomain, state.APIVersion),
		Path:       shopifyGraphQLProjectionPath,
		Request: map[string]any{
			"operation":           "Tier1Inventory",
			"document":            document,
			"query":               emptyToNil(query),
			"reverse":             false,
			"page_size":           shopifyGraphQLPageSize,
			"api_version":         state.APIVersion,
			"cursor_since":        since.UTC().Format(time.RFC3339),
			"local_snapshot_scan": mode == shopifySyncModeMonitor,
		},
	}

	items := make([]shopifyGraphQLInventoryItem, 0, shopifyGraphQLPageSize)
	latestUpdatedAt := time.Time{}
	after := ""

	for {
		variables := map[string]any{
			"first":   shopifyGraphQLPageSize,
			"after":   emptyToNil(after),
			"query":   query,
			"reverse": false,
		}
		connection, err := projectionPage[shopifyInventoryItemConnection](ctx, state, document, variables, "Tier1Inventory", "inventoryItems")
		if err != nil {
			return nil, sourceRequest, time.Time{}, err
		}
		for _, edge := range connection.Edges {
			item := edge.Node
			if strings.TrimSpace(item.ID) == "" {
				continue
			}
			includeItem := localFilterSince.IsZero()
			if parsed := parseShopifyUpdatedAt(item.UpdatedAt); !parsed.IsZero() && parsed.After(latestUpdatedAt) {
				latestUpdatedAt = parsed
			}
			if !localFilterSince.IsZero() {
				if parsed := parseShopifyUpdatedAt(item.UpdatedAt); !parsed.IsZero() && parsed.After(localFilterSince) {
					includeItem = true
				}
			}
			for _, levelEdge := range item.InventoryLevels.Edges {
				if parsed := parseShopifyUpdatedAt(levelEdge.Node.UpdatedAt); !parsed.IsZero() && parsed.After(latestUpdatedAt) {
					latestUpdatedAt = parsed
				}
				if !localFilterSince.IsZero() {
					if parsed := parseShopifyUpdatedAt(levelEdge.Node.UpdatedAt); !parsed.IsZero() && parsed.After(localFilterSince) {
						includeItem = true
					}
				}
			}
			if includeItem {
				items = append(items, item)
			}
		}
		if !connection.PageInfo.HasNextPage || strings.TrimSpace(connection.PageInfo.EndCursor) == "" {
			break
		}
		after = connection.PageInfo.EndCursor
	}

	return items, sourceRequest, latestUpdatedAt, nil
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
	query := shopifyUpdatedSinceFilter(since)
	sourceRequest := shopifySourceRequest{
		APIBaseURL: fmt.Sprintf(defaultShopifyBaseURL, state.ShopDomain, state.APIVersion),
		Path:       shopifyGraphQLProjectionPath,
		Request: map[string]any{
			"operation":   "Tier1Fulfillments",
			"document":    document,
			"query":       query,
			"sortKey":     "UPDATED_AT",
			"reverse":     false,
			"page_size":   shopifyGraphQLPageSize,
			"api_version": state.APIVersion,
		},
	}

	fulfillmentOrders := make([]shopifyGraphQLFulfillmentOrder, 0, shopifyGraphQLPageSize)
	latestUpdatedAt := time.Time{}
	after := ""

	for {
		variables := map[string]any{
			"first":   shopifyGraphQLPageSize,
			"after":   emptyToNil(after),
			"query":   query,
			"reverse": false,
			"sortKey": "UPDATED_AT",
		}
		connection, err := projectionPage[shopifyFulfillmentOrderConnection](ctx, state, document, variables, "Tier1Fulfillments", "fulfillmentOrders")
		if err != nil {
			return nil, sourceRequest, time.Time{}, err
		}
		for _, edge := range connection.Edges {
			fulfillment := edge.Node
			if strings.TrimSpace(fulfillment.ID) == "" {
				continue
			}
			fulfillmentOrders = append(fulfillmentOrders, fulfillment)
			if parsed := parseShopifyUpdatedAt(fulfillment.UpdatedAt); !parsed.IsZero() && parsed.After(latestUpdatedAt) {
				latestUpdatedAt = parsed
			}
		}
		if !connection.PageInfo.HasNextPage || strings.TrimSpace(connection.PageInfo.EndCursor) == "" {
			break
		}
		after = connection.PageInfo.EndCursor
	}

	return fulfillmentOrders, sourceRequest, latestUpdatedAt, nil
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

	records := make([]shopifyGraphQLDiscountRecord, 0, 32)
	latestUpdatedAt := time.Time{}
	codeAfter := ""
	for {
		variables := map[string]any{
			"first":   shopifyGraphQLPageSize,
			"after":   emptyToNil(codeAfter),
			"query":   query,
			"reverse": false,
			"sortKey": "UPDATED_AT",
		}
		connection, err := projectionPage[shopifyCodeDiscountNodeConnection](ctx, state, codeDocument, variables, "Tier1CodeDiscounts", "codeDiscountNodes")
		if err != nil {
			return nil, sourceRequest, time.Time{}, err
		}
		for _, edge := range connection.Edges {
			node := edge.Node
			if strings.TrimSpace(node.ID) == "" {
				continue
			}
			record := shopifyGraphQLDiscountRecord{
				NodeGID:            node.ID,
				DiscountType:       node.CodeDiscount.TypeName,
				Title:              node.CodeDiscount.Title,
				Status:             node.CodeDiscount.Status,
				StartsAt:           node.CodeDiscount.StartsAt,
				EndsAt:             node.CodeDiscount.EndsAt,
				UpdatedAt:          discountUpdatedAt(node.CodeDiscount.UpdatedAt, node.Events, node.CodeDiscount.StartsAt, node.CodeDiscount.EndsAt),
				rawProviderJSON:    node.rawProviderJSON,
				rawProviderPayload: node.rawProviderPayload,
			}
			records = append(records, record)
			if parsed := parseShopifyUpdatedAt(record.UpdatedAt); !parsed.IsZero() && parsed.After(latestUpdatedAt) {
				latestUpdatedAt = parsed
			}
		}
		if !connection.PageInfo.HasNextPage || strings.TrimSpace(connection.PageInfo.EndCursor) == "" {
			break
		}
		codeAfter = connection.PageInfo.EndCursor
	}

	autoAfter := ""
	for {
		variables := map[string]any{
			"first":   shopifyGraphQLPageSize,
			"after":   emptyToNil(autoAfter),
			"query":   query,
			"reverse": false,
		}
		connection, err := projectionPage[shopifyAutomaticDiscountNodeConnection](ctx, state, autoDocument, variables, "Tier1AutomaticDiscounts", "automaticDiscountNodes")
		if err != nil {
			return nil, sourceRequest, time.Time{}, err
		}
		for _, edge := range connection.Edges {
			node := edge.Node
			if strings.TrimSpace(node.ID) == "" {
				continue
			}
			record := shopifyGraphQLDiscountRecord{
				NodeGID:            node.ID,
				DiscountType:       node.AutomaticDiscount.TypeName,
				Title:              node.AutomaticDiscount.Title,
				Status:             node.AutomaticDiscount.Status,
				StartsAt:           node.AutomaticDiscount.StartsAt,
				EndsAt:             node.AutomaticDiscount.EndsAt,
				UpdatedAt:          discountUpdatedAt(node.AutomaticDiscount.UpdatedAt, node.Events, node.AutomaticDiscount.StartsAt, node.AutomaticDiscount.EndsAt),
				rawProviderJSON:    node.rawProviderJSON,
				rawProviderPayload: node.rawProviderPayload,
			}
			records = append(records, record)
			if parsed := parseShopifyUpdatedAt(record.UpdatedAt); !parsed.IsZero() && parsed.After(latestUpdatedAt) {
				latestUpdatedAt = parsed
			}
		}
		if !connection.PageInfo.HasNextPage || strings.TrimSpace(connection.PageInfo.EndCursor) == "" {
			break
		}
		autoAfter = connection.PageInfo.EndCursor
	}

	return records, sourceRequest, latestUpdatedAt, nil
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
	query := shopifyUpdatedSinceFilter(since)
	sourceRequest := shopifySourceRequest{
		APIBaseURL: fmt.Sprintf(defaultShopifyBaseURL, state.ShopDomain, state.APIVersion),
		Path:       shopifyGraphQLProjectionPath,
		Request: map[string]any{
			"operation": "Tier1Marketing",
			"document":  document,
			"query":     query,
			// Shopify does not expose UPDATED_AT as a supported marketing sort key.
			// The updated_at query filter remains the authoritative freshness gate.
			"sortKey":     "ID",
			"reverse":     false,
			"page_size":   shopifyGraphQLPageSize,
			"api_version": state.APIVersion,
		},
	}

	activities := make([]shopifyGraphQLMarketingActivity, 0, shopifyGraphQLPageSize)
	latestUpdatedAt := time.Time{}
	after := ""
	for {
		variables := map[string]any{
			"first":   shopifyGraphQLPageSize,
			"after":   emptyToNil(after),
			"query":   query,
			"reverse": false,
			"sortKey": "ID",
		}
		connection, err := projectionPage[shopifyMarketingActivityConnection](ctx, state, document, variables, "Tier1Marketing", "marketingActivities")
		if err != nil {
			return nil, sourceRequest, time.Time{}, err
		}
		for _, edge := range connection.Edges {
			activity := edge.Node
			if strings.TrimSpace(activity.ID) == "" {
				continue
			}
			activities = append(activities, activity)
			if parsed := parseShopifyUpdatedAt(activity.UpdatedAt); !parsed.IsZero() && parsed.After(latestUpdatedAt) {
				latestUpdatedAt = parsed
			}
		}
		if !connection.PageInfo.HasNextPage || strings.TrimSpace(connection.PageInfo.EndCursor) == "" {
			break
		}
		after = connection.PageInfo.EndCursor
	}

	return activities, sourceRequest, latestUpdatedAt, nil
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

func buildCustomerRecord(state *shopifyState, customer shopifyGraphQLCustomer, sourceRequest shopifySourceRequest) (record nexadapter.AdapterInboundRecord) {
	defer func() { record = bindShopifyImmutableRecord(state, record) }()
	connectionID, err := nexadapter.RequireConnection(state.ConnectionID)
	if err != nil {
		nexadapter.LogError("shopify customer build: %v", err)
		return nexadapter.AdapterInboundRecord{}
	}

	customerGID := strings.TrimSpace(customer.ID)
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
	connectionID, err := nexadapter.RequireConnection(state.ConnectionID)
	if err != nil {
		nexadapter.LogError("shopify product build: %v", err)
		return nexadapter.AdapterInboundRecord{}
	}

	productGID := strings.TrimSpace(product.ID)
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
	connectionID, err := nexadapter.RequireConnection(state.ConnectionID)
	if err != nil {
		nexadapter.LogError("shopify collection build: %v", err)
		return nexadapter.AdapterInboundRecord{}
	}

	collectionGID := strings.TrimSpace(collection.ID)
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
	connectionID, err := nexadapter.RequireConnection(state.ConnectionID)
	if err != nil {
		nexadapter.LogError("shopify inventory build: %v", err)
		return nil
	}

	itemGID := strings.TrimSpace(item.ID)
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
			shopifyUpdatedAtOrNow(firstNonBlank(level.UpdatedAt, item.UpdatedAt)).UnixMilli(),
			fmt.Sprintf("inventory item=%s location=%s available=%d tracked=%t", threadName, firstNonBlank(level.Location.Name, "unknown"), inventoryQuantity(level, "available"), item.Tracked),
			providerPayloadEnvelope(item.rawProviderJSON, item.rawProviderPayload, item),
		)
		records = append(records, record)
	}
	return records
}

func buildFulfillmentRecord(state *shopifyState, fulfillment shopifyGraphQLFulfillmentOrder, sourceRequest shopifySourceRequest) (record nexadapter.AdapterInboundRecord) {
	defer func() { record = bindShopifyImmutableRecord(state, record) }()
	connectionID, err := nexadapter.RequireConnection(state.ConnectionID)
	if err != nil {
		nexadapter.LogError("shopify fulfillment build: %v", err)
		return nexadapter.AdapterInboundRecord{}
	}

	fulfillmentGID := strings.TrimSpace(fulfillment.ID)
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
	connectionID, err := nexadapter.RequireConnection(state.ConnectionID)
	if err != nil {
		nexadapter.LogError("shopify discount build: %v", err)
		return nexadapter.AdapterInboundRecord{}
	}

	discountGID := strings.TrimSpace(discount.NodeGID)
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
	connectionID, err := nexadapter.RequireConnection(state.ConnectionID)
	if err != nil {
		nexadapter.LogError("shopify marketing build: %v", err)
		return nexadapter.AdapterInboundRecord{}
	}

	activityGID := strings.TrimSpace(activity.ID)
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
	if raw, ok := response.rawData[field]; ok {
		var parsed T
		if err := json.Unmarshal(raw, &parsed); err != nil {
			return nil, fmt.Errorf("decode Shopify graphql %s field: %w", field, err)
		}
		return &parsed, nil
	}
	raw, ok := response.Data[field]
	if !ok {
		return nil, fmt.Errorf("Shopify graphql response missing field %q", field)
	}
	body, err := json.Marshal(raw)
	if err != nil {
		return nil, fmt.Errorf("marshal Shopify graphql %s field: %w", field, err)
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
