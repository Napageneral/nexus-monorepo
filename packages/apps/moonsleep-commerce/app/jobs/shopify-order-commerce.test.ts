import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  parseShopifyLineItemRecord,
  parseShopifyOrderRecord,
  projectParsedShopifyLineItem,
  projectParsedShopifyOrder,
  type ShopifyCommerceClient,
  type ShopifyCommerceJobContext,
} from "./shopify-order-commerce.js";
import shopifyOrderCommerceJob from "./shopify-order-commerce.js";

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function recordPayload(raw: string) {
  return {
    source_metadata: {
      provider_payload: {
        provider_object_json: raw,
        provider_object_sha256: sha256(raw),
      },
    },
  };
}

function orderRecord(overrides: Record<string, unknown> = {}) {
  const raw =
    '{"id":900719925474099312346,"name":"#SYNTH-1","customer":{"id":900719925474099312345},"total_price":"199.00"}';
  return {
    id: "record-order-revision-1",
    payload_sha256: "1".repeat(64),
    provider_account_ref: "moonsleepco.myshopify.com",
    provider_record_id: "shopify-order-900719925474099312346",
    record_id: "shopify:shopify-primary:order:900719925474099312346:revision-1",
    timestamp: 1_784_640_001_000,
    platform: "shopify",
    source_record_type: "shopify.order",
    source_space_id: "moonsleepco.myshopify.com",
    space_id: "moonsleepco.myshopify.com",
    payload: recordPayload(raw),
    metadata: {
      family: "order",
      revision_hash: "b".repeat(64),
      provider_ids: {
        order_id: "900719925474099312346",
        customer_id: "900719925474099312345",
      },
      row: {
        shop_domain: "moonsleepco.myshopify.com",
        order_id: "900719925474099312346",
        customer_id: "900719925474099312345",
        name: "#SYNTH-1",
        currency: "USD",
        subtotal_price: "199.00",
        total_price: "199.00",
        financial_status: "paid",
        fulfillment_status: "unfulfilled",
        billing_address: { zip: "78701", city: "Austin", address1: "1 Synthetic Way" },
        shipping_address: { address1: "2 Replay Road", city: "Austin", zip: "78702" },
      },
    },
    ...overrides,
  };
}

function lineItemRecord(overrides: Record<string, unknown> = {}) {
  const raw =
    '{"id":900719925474099312347,"product_id":900719925474099312348,"quantity":1,"price":"199.00"}';
  return {
    id: "record-line-revision-1",
    payload_sha256: "2".repeat(64),
    provider_account_ref: "moonsleepco.myshopify.com",
    provider_record_id: "shopify-line-item-900719925474099312347",
    record_id:
      "shopify:shopify-primary:line_item:900719925474099312346:900719925474099312347:revision-1",
    timestamp: 1_784_640_002_000,
    platform: "shopify",
    source_record_type: "shopify.line_item",
    source_space_id: "moonsleepco.myshopify.com",
    space_id: "moonsleepco.myshopify.com",
    payload: recordPayload(raw),
    metadata: {
      family: "line_item",
      revision_hash: "c".repeat(64),
      provider_ids: {
        order_id: "900719925474099312346",
        line_item_id: "900719925474099312347",
      },
      row: {
        shop_domain: "moonsleepco.myshopify.com",
        order_id: "900719925474099312346",
        line_item_id: "900719925474099312347",
        product_id: "900719925474099312348",
        variant_id: "900719925474099312349",
        sku: "SYNTHETIC-SKU",
        title: "Synthetic Product",
        quantity: 1,
        price: "199.00",
      },
    },
    ...overrides,
  };
}

function receipt(sourceRecordId: string) {
  const sourceRecordPayloadSha256 = sourceRecordId.includes("line")
    ? "2".repeat(64)
    : "1".repeat(64);
  return {
    created: true,
    replayed: false,
    became_current: true,
    row_id: `commerce_order_${"a".repeat(64)}`,
    revision_id: "commerce-revision",
    source_record_id: sourceRecordId,
    source_record_payload_sha256: sourceRecordPayloadSha256,
    projection_payload_sha256: "e".repeat(64),
  };
}

describe("Shopify order and line-item commerce projection", () => {
  it("requires the canonical immutable Record custody fields", () => {
    expect(() => parseShopifyOrderRecord(orderRecord({ payload_sha256: "" }))).toThrow(
      "requires payload_sha256",
    );
    expect(() => parseShopifyOrderRecord(orderRecord({ payload_sha256: "not-a-digest" }))).toThrow(
      "payload_sha256 is malformed",
    );
    expect(() => parseShopifyOrderRecord(orderRecord({ provider_record_id: "" }))).toThrow(
      "requires provider_record_id",
    );
    expect(() => parseShopifyOrderRecord(orderRecord({ provider_account_ref: "" }))).toThrow(
      "requires provider_account_ref",
    );
  });

  it("preserves lossless source binding, customer anchor, and immutable address snapshots", () => {
    const parsed = parseShopifyOrderRecord(orderRecord());
    expect(parsed).toMatchObject({
      family: "order",
      sourceRecordId: "record-order-revision-1",
      input: {
        order_id: "gid://shopify/Order/900719925474099312346",
        customer_shopify_gid: "gid://shopify/Customer/900719925474099312345",
        source_payload_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        source_record_payload_sha256: "1".repeat(64),
        source_provider_record_id: "shopify-order-900719925474099312346",
        currency: "USD",
        total_price: "199.00",
      },
    });
    if (parsed.family !== "order") throw new Error("expected order");
    expect(parsed.input.billing_address_sha256).toBe(
      sha256('{"address1":"1 Synthetic Way","city":"Austin","zip":"78701"}'),
    );
    expect(parsed.input.shipping_address_sha256).toBe(
      sha256('{"address1":"2 Replay Road","city":"Austin","zip":"78702"}'),
    );
  });

  it("resolves the exact Shopify customer contact before observing the order", async () => {
    const parsed = parseShopifyOrderRecord(
      orderRecord({ provider_account_ref: "shopify-account-key" }),
    );
    if (parsed.family !== "order") throw new Error("expected order");
    const observe = vi.fn(async (input: Record<string, unknown>) => {
      expect(input).toMatchObject({
        space_id: "shopify-account-key",
        customer_contact_id: "contact-shopify-customer",
        customer_entity_id: "entity-canonical-customer",
      });
      expect(input).not.toHaveProperty("customer_shopify_gid");
      return receipt("record-order-revision-1");
    });
    const client = {
      contacts: {
        observe: vi.fn(),
        resolve: vi.fn(async () => ({
          found: true,
          contact: {
            id: "contact-shopify-customer",
            canonical_entity_id: "entity-canonical-customer",
          },
        })),
      },
      entities: { resolve: vi.fn(), tags: { list: vi.fn() } },
      commerce: {
        orders: { observe, get: vi.fn() },
        "line-items": { observe: vi.fn() },
      },
    } as unknown as ShopifyCommerceClient;
    const result = await projectParsedShopifyOrder(client, parsed);
    expect(result).toMatchObject({
      created: true,
      source_record_id: "record-order-revision-1",
      canonical_order_target: {
        subject_class: "moonsleep.commerce_order",
        target_id: `commerce_order_${"a".repeat(64)}`,
        adapter_contract_id: "moonsleep.commerce-order.target-adapter.v1",
      },
    });
    expect(client.contacts.resolve).toHaveBeenCalledWith({
      platform: "shopify",
      space_id: "moonsleepco.myshopify.com",
      contact_id: "gid://shopify/Customer/900719925474099312345",
    });
    expect(client.contacts.observe).not.toHaveBeenCalled();
  });

  it("replay-safely observes a missing customer from the exact order snapshot", async () => {
    const sourceJson =
      '{"id":900719925474099312346,"name":"#SYNTH-1","customer":{"id":900719925474099312345,"first_name":"Ada","last_name":"Lovelace"},"total_price":"199.00"}';
    const record = orderRecord({
      payload: recordPayload(sourceJson),
    });
    const parsed = parseShopifyOrderRecord(record);
    if (parsed.family !== "order") throw new Error("expected order");
    const orderObserve = vi
      .fn()
      .mockResolvedValueOnce(receipt("record-order-revision-1"))
      .mockResolvedValueOnce({
        ...receipt("record-order-revision-1"),
        created: false,
        replayed: true,
        became_current: false,
      });
    const contactResolve = vi
      .fn()
      .mockResolvedValueOnce({ found: false, contact: null })
      .mockResolvedValue({
        found: true,
        contact: {
          id: "contact-shopify-customer",
          canonical_entity_id: "entity-canonical-customer",
        },
      });
    const contactObserve = vi.fn(async (input: Record<string, unknown>) => {
      expect(input).toEqual({
        platform: "shopify",
        space_id: "moonsleepco.myshopify.com",
        contact_id: "gid://shopify/Customer/900719925474099312345",
        source_observation_id:
          "moonsleep-commerce:shopify-order-customer:v1:record-order-revision-1",
        observed_at: 1_784_640_001_000,
        contact_name: "Ada Lovelace",
        entity_name: "Ada Lovelace",
        tags: ["Customer", "Shopify"],
      });
      return {
        contact: {
          id: "contact-shopify-customer",
          platform: "shopify",
          space_id: "moonsleepco.myshopify.com",
          contact_id: "gid://shopify/Customer/900719925474099312345",
        },
        entity: { id: "entity-observed-customer" },
        canonical_entity_id: "entity-canonical-customer",
        observation: {
          source_observation_id:
            "moonsleep-commerce:shopify-order-customer:v1:record-order-revision-1",
        },
        created_contact: true,
        created_entity: true,
        replayed: false,
      };
    });
    const client = {
      contacts: { resolve: contactResolve, observe: contactObserve },
      entities: {
        resolve: vi.fn(async () => ({ canonical_id: "entity-canonical-customer" })),
        tags: { list: vi.fn(async () => ({ tags: ["Shopify", "Customer"] })) },
      },
      commerce: {
        orders: { observe: orderObserve, get: vi.fn() },
        "line-items": { observe: vi.fn() },
      },
    } as unknown as ShopifyCommerceClient;
    await expect(projectParsedShopifyOrder(client, parsed)).resolves.toMatchObject({
      created: true,
      source_record_id: "record-order-revision-1",
    });
    await expect(projectParsedShopifyOrder(client, parsed)).resolves.toMatchObject({
      created: false,
      replayed: true,
      source_record_id: "record-order-revision-1",
    });
    expect(contactObserve).toHaveBeenCalledOnce();
    expect(contactResolve).toHaveBeenCalledTimes(3);
    expect(orderObserve).toHaveBeenCalledWith(
      expect.objectContaining({
        customer_contact_id: "contact-shopify-customer",
        customer_entity_id: "entity-canonical-customer",
      }),
    );
  });

  it("fails before commerce mutation when a customer anchor lacks embedded source evidence", () => {
    const sourceJson =
      '{"id":900719925474099312346,"name":"#SYNTH-1","customer":null,"total_price":"199.00"}';
    expect(() =>
      parseShopifyOrderRecord(
        orderRecord({
          payload: recordPayload(sourceJson),
        }),
      ),
    ).toThrow("requires an embedded customer object");
  });

  it("uses the committed parent order currency for line-item observation", async () => {
    const parsed = parseShopifyLineItemRecord(lineItemRecord());
    if (parsed.family !== "line_item") throw new Error("expected line item");
    const observe = vi.fn(async (input: Record<string, unknown>) => {
      expect(input).toMatchObject({
        order_id: "gid://shopify/Order/900719925474099312346",
        line_item_id: "gid://shopify/LineItem/900719925474099312347",
        product_id: "900719925474099312348",
        variant_id: "900719925474099312349",
        currency: "USD",
      });
      return receipt("record-line-revision-1");
    });
    const client = {
      contacts: { resolve: vi.fn(), observe: vi.fn() },
      entities: { resolve: vi.fn(), tags: { list: vi.fn() } },
      commerce: {
        orders: {
          observe: vi.fn(),
          get: vi.fn(async () => ({ found: true, revision: { currency: "USD" } })),
        },
        "line-items": { observe },
      },
    } as unknown as ShopifyCommerceClient;
    await expect(projectParsedShopifyLineItem(client, parsed)).resolves.toMatchObject({
      source_record_id: "record-line-revision-1",
    });
  });

  it("rejects hash drift, anchor drift, unsafe quantities, and missing parents", async () => {
    expect(() =>
      parseShopifyOrderRecord(orderRecord({ source_record_type: "shopify.line_item" })),
    ).toThrow("expected shopify.order Record");
    expect(() =>
      parseShopifyLineItemRecord(lineItemRecord({ source_space_id: "foreign-shop.myshopify.com" })),
    ).toThrow("space does not match");
    expect(() =>
      parseShopifyOrderRecord(
        orderRecord({
          payload: {
            source_metadata: {
              provider_payload: {
                provider_object_json: "{}",
                provider_object_sha256: "0".repeat(64),
              },
            },
          },
        }),
      ),
    ).toThrow("hash does not match");
    const anchorDrift = orderRecord();
    (anchorDrift.metadata as Record<string, unknown>).provider_ids = {
      order_id: "123",
      customer_id: "900719925474099312345",
    };
    expect(() => parseShopifyOrderRecord(anchorDrift)).toThrow("order anchors disagree");
    const unsafe = lineItemRecord();
    ((unsafe.metadata as Record<string, unknown>).row as Record<string, unknown>).quantity =
      Number.MAX_SAFE_INTEGER + 1;
    expect(() => parseShopifyLineItemRecord(unsafe)).toThrow("safe integer");

    const parsed = parseShopifyLineItemRecord(lineItemRecord());
    if (parsed.family !== "line_item") throw new Error("expected line item");
    const lineObserve = vi.fn();
    const client = {
      contacts: { resolve: vi.fn(), observe: vi.fn() },
      entities: { resolve: vi.fn(), tags: { list: vi.fn() } },
      commerce: {
        orders: { observe: vi.fn(), get: vi.fn(async () => ({ found: false })) },
        "line-items": { observe: lineObserve },
      },
    } as unknown as ShopifyCommerceClient;
    await expect(projectParsedShopifyLineItem(client, parsed)).rejects.toThrow(
      "parent order is not projected",
    );
    expect(lineObserve).not.toHaveBeenCalled();
  });

  it("parses an exact legacy text order from its immutable normalized row only when enabled", () => {
    const record = orderRecord({
      source_record_type: "text",
      provider_account_ref: "moonsleepco.myshopify.com",
      provider_record_id: "shopify:shopify:shopify-primary:order:900719925474099312346:revision-1",
      payload: { source_metadata: {} },
    });
    (record.metadata as Record<string, unknown>).connection_id = "shopify-primary";
    expect(() => parseShopifyOrderRecord(record)).toThrow("expected shopify.order Records");
    expect(parseShopifyOrderRecord(record, { allowLegacyText: true })).toMatchObject({
      family: "order",
      input: { order_name: "#SYNTH-1" },
    });
  });

  it("keeps unrelated durable events out of the dormant commerce job", async () => {
    const recordsGet = vi.fn();
    await expect(
      shopifyOrderCommerceJob({
        input: { event: { type: "other.event", properties: { platform: "shopify" } } },
        nex: { records: { get: recordsGet } } as never,
      }),
    ).resolves.toEqual({ projected: false, reason: "not_record_ingested" });
    expect(recordsGet).not.toHaveBeenCalled();
  });

  it.each([
    ["duplicate id", [orderRecord(), orderRecord()], /duplicate or unexpected/],
    ["unexpected id", [orderRecord(), lineItemRecord({ id: "other" })], /duplicate or unexpected/],
    ["short batch", [orderRecord()], /did not load every/],
    ["blank id", [orderRecord(), { id: "  " }], /without an id/],
    ["non-object entry", [orderRecord(), null], /malformed Record/],
    ["non-array records", {}, /did not load every/],
  ] as const)("rejects %s before customer or commerce writes", async (_, records, error) => {
    const ids = [orderRecord().id, lineItemRecord().id];
    const observe = vi.fn();
    const nex = {
      records: { get: vi.fn(), get_many: async () => ({ records }) },
      contacts: { resolve: vi.fn(), observe },
      entities: { resolve: vi.fn() },
      commerce: {
        orders: { get: vi.fn(), observe, observe_many: observe },
        "line-items": { observe, observe_many: observe },
      },
    };
    await expect(
      shopifyOrderCommerceJob({
        input: { events: ids.map((record_id) => ({ properties: { record_id } })) },
        nex,
      }),
    ).rejects.toThrow(error);
    expect(nex.contacts.resolve).not.toHaveBeenCalled();
    expect(observe).not.toHaveBeenCalled();
  });

  it("projects a batch in Order-before-line-item dependency order", async () => {
    const order = orderRecord();
    ((order.metadata as Record<string, unknown>).row as Record<string, unknown>).customer_id = null;
    (
      (order.metadata as Record<string, unknown>).provider_ids as Record<string, unknown>
    ).customer_id = null;
    const line = lineItemRecord();
    let orderProjected = false;
    const client = {
      records: {
        get: vi.fn(async ({ id }: { id: string }) => ({
          record: id === order.id ? order : line,
        })),
        get_many: vi.fn(async ({ ids }: { ids: string[] }) => ({
          records: ids.map((id) => (id === order.id ? order : line)),
        })),
      },
      contacts: { resolve: vi.fn(), observe: vi.fn() },
      entities: { resolve: vi.fn() },
      commerce: {
        orders: {
          observe: vi.fn(async () => {
            orderProjected = true;
            return receipt(String(order.id));
          }),
          observe_many: vi.fn(async ({ observations }: { observations: unknown[] }) => ({
            results: await Promise.all(
              observations.map(async () => {
                orderProjected = true;
                return receipt(String(order.id));
              }),
            ),
          })),
          get: vi.fn(async () => ({ found: orderProjected, revision: { currency: "USD" } })),
        },
        "line-items": {
          observe: vi.fn(async () => {
            expect(orderProjected).toBe(true);
            return receipt(String(line.id));
          }),
          observe_many: vi.fn(async ({ observations }: { observations: unknown[] }) => ({
            results: observations.map(() => {
              expect(orderProjected).toBe(true);
              return receipt(String(line.id));
            }),
          })),
        },
      },
    } as unknown as ShopifyCommerceClient & {
      records: {
        get(params: { id: string }): Promise<unknown>;
        get_many(params: { ids: string[] }): Promise<unknown>;
      };
    };

    await expect(
      shopifyOrderCommerceJob({
        input: {
          events: [
            { type: "record.ingested", properties: { record_id: line.id } },
            { type: "record.ingested", properties: { record_id: order.id } },
          ],
        },
        nex: client,
      }),
    ).resolves.toMatchObject({
      projected: true,
      records: 2,
      orders: 1,
      line_items: 1,
      projection_receipts: [
        {
          projector: "moonsleep-commerce.shopify-order-commerce",
          family: "order",
          record_id: "record-order-revision-1",
          status: "completed",
          projection_receipt_id: expect.stringMatching(
            /^shopify_commerce_projection_[0-9a-f]{32}$/,
          ),
          result_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        },
        {
          projector: "moonsleep-commerce.shopify-order-commerce",
          family: "line_item",
          record_id: "record-line-revision-1",
          status: "completed",
          projection_receipt_id: expect.stringMatching(
            /^shopify_commerce_projection_[0-9a-f]{32}$/,
          ),
          result_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        },
      ],
    });
    expect(client.commerce.orders.observe_many).toHaveBeenCalledTimes(1);
    expect(client.commerce.orders.get).not.toHaveBeenCalled();
    expect(client.commerce["line-items"].observe_many).toHaveBeenCalledTimes(1);
  });

  it("quarantines one invalid commerce Record without poisoning valid projections", async () => {
    const order = orderRecord();
    ((order.metadata as Record<string, unknown>).row as Record<string, unknown>).customer_id = null;
    (
      (order.metadata as Record<string, unknown>).provider_ids as Record<string, unknown>
    ).customer_id = null;
    const invalidLine = lineItemRecord({ id: "record-line-invalid" });
    ((invalidLine.metadata as Record<string, unknown>).row as Record<string, unknown>).quantity =
      Number.MAX_SAFE_INTEGER + 1;
    const client = {
      records: {
        get: vi.fn(),
        get_many: vi.fn(async () => ({ records: [order, invalidLine] })),
      },
      contacts: { resolve: vi.fn(), observe: vi.fn() },
      entities: { resolve: vi.fn() },
      commerce: {
        orders: {
          observe: vi.fn(),
          observe_many: vi.fn(async () => ({ results: [receipt(String(order.id))] })),
          get: vi.fn(),
        },
        "line-items": { observe: vi.fn(), observe_many: vi.fn() },
      },
    } satisfies ShopifyCommerceJobContext["nex"];

    await expect(
      shopifyOrderCommerceJob({
        input: {
          events: [
            { type: "record.ingested", properties: { record_id: order.id } },
            { type: "record.ingested", properties: { record_id: invalidLine.id } },
          ],
        },
        nex: client,
      }),
    ).resolves.toMatchObject({
      projected: true,
      records: 2,
      orders: 1,
      line_items: 0,
      completed: 1,
      quarantined: 1,
      projection_receipts: [
        { record_id: "record-order-revision-1", status: "completed" },
        {
          record_id: "record-line-invalid",
          status: "quarantined",
          error_code: "invalid_commerce_record",
        },
      ],
    });
    expect(client.commerce.orders.observe_many).toHaveBeenCalledTimes(1);
    expect(client.commerce["line-items"].observe_many).not.toHaveBeenCalled();
  });

  it("projects reordered line items in event order and skips the empty Order batch", async () => {
    const line = lineItemRecord();
    const second = lineItemRecord({ id: "record-line-revision-2" });
    const ids = [line.id, second.id];
    const ordersObserveMany = vi.fn();
    const lineItemsObserveMany = vi.fn(async () => ({ results: ids.map(receipt) }));
    const client = {
      records: {
        get: vi.fn(),
        get_many: vi.fn(async () => ({ records: [second, line] })),
      },
      contacts: { resolve: vi.fn(), observe: vi.fn() },
      entities: { resolve: vi.fn() },
      commerce: {
        orders: {
          observe: vi.fn(),
          observe_many: ordersObserveMany,
          get: vi.fn(async () => ({ found: true, revision: { currency: "USD" } })),
        },
        "line-items": {
          observe: vi.fn(),
          observe_many: lineItemsObserveMany,
        },
      },
    } satisfies ShopifyCommerceJobContext["nex"];

    await expect(
      shopifyOrderCommerceJob({
        input: {
          events: ids.map((record_id) => ({ type: "record.ingested", properties: { record_id } })),
        },
        nex: client,
      }),
    ).resolves.toMatchObject({
      projected: true,
      records: 2,
      orders: 0,
      line_items: 2,
      projection_receipts: ids.map((record_id) => ({ record_id, status: "completed" })),
    });
    expect(client.records.get_many).toHaveBeenCalledWith({ ids });
    expect(lineItemsObserveMany).toHaveBeenCalledWith({
      observations: ids.map((source_record_id) => expect.objectContaining({ source_record_id })),
    });
    expect(ordersObserveMany).not.toHaveBeenCalled();
    expect(lineItemsObserveMany).toHaveBeenCalledTimes(1);
  });
});
