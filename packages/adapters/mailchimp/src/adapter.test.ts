import { getEventListeners } from "node:events";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __test__ } from "./adapter.js";
import { startProviderStub, type ProviderStub, type StubFixture, type StubMessage } from "./provider-stub.js";

const client = {
  connectionId: "moon-mailchimp",
  accountLabel: "MoonSleep Mailchimp",
  marketingApiKey: "secret-us20",
  transactionalApiKey: "secret",
  marketingBaseUrl: "https://us20.api.mailchimp.com/3.0",
  transactionalBaseUrl: "https://mandrillapp.com/api/1.0",
  fetchFn: fetch,
  runtimeConfig: {},
};

const campaignTime = "2026-08-14T12:00:00Z";
const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

function campaign(id: string, sendTime: Date, recipients: number) {
  return {
    id,
    send_time: sendTime.toISOString(),
    subject: `Update ${id}`,
    recipients: Array.from({ length: recipients }, (_, index) => ({
      email_id: `${id}-r${index}`,
      email_address: `customer-${index}@example.com`,
    })),
  };
}

function message(index: number, sentAt: Date, extra: Partial<StubMessage> = {}): StubMessage {
  return {
    _id: `msg-${index}`,
    ts: Math.floor(sentAt.getTime() / 1000),
    email: `customer-${index}@example.com`,
    subject: "An update on your MoonSleep order",
    state: "sent",
    ...extra,
  };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function stubbedClient(fixture: StubFixture, runtimeConfig: Record<string, unknown> = {}) {
  const stub = await startProviderStub(fixture);
  const stateDir = mkdtempSync(join(tmpdir(), "mailchimp-adapter-"));
  const previous = process.env.NEXUS_ADAPTER_STATE_DIR;
  process.env.NEXUS_ADAPTER_STATE_DIR = stateDir;
  cleanups.push(async () => {
    await stub.close();
    rmSync(stateDir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.NEXUS_ADAPTER_STATE_DIR;
    else process.env.NEXUS_ADAPTER_STATE_DIR = previous;
  });
  return {
    stub,
    stateDir,
    client: {
      ...client,
      marketingBaseUrl: stub.marketingBaseUrl,
      transactionalBaseUrl: stub.transactionalBaseUrl,
      runtimeConfig,
    },
  };
}

function receipts(stateDir: string): Record<string, unknown>[] {
  const root = join(stateDir, "ingestion-run-history");
  return readdirSync(root)
    .sort()
    .map((name) => JSON.parse(readFileSync(join(root, name), "utf8")) as Record<string, unknown>);
}

const backfillMode = { kind: "backfill" } as const;

async function backfill(stubbed: Awaited<ReturnType<typeof stubbedClient>>, since: Date, to: Date) {
  const emitted: Array<{ payload: { external_record_id: string; timestamp: number; metadata?: Record<string, unknown> } }> = [];
  await __test__.ingestWindow(stubbed.client, { since, to }, (record) => emitted.push(record), backfillMode);
  return emitted;
}

const ids = (records: Array<{ payload: { external_record_id: string } }>) =>
  records.map((record) => record.payload.external_record_id);

const timestamps = (records: Array<{ payload: { timestamp: number } }>) =>
  records.map((record) => record.payload.timestamp);

const isNonDecreasing = (values: number[]) => values.every((value, index) => index === 0 || value >= values[index - 1]!);

function stageDirectory(): string {
  const dir = mkdtempSync(join(tmpdir(), "mailchimp-stage-test-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type StagedRecord = { payload: { external_record_id: string; timestamp: number; metadata?: Record<string, unknown> } };

function chunkLines(path: string): StagedRecord[] {
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as StagedRecord);
}

describe("Mailchimp read-only evidence adapter", () => {
  it("grounds the connection in a stable local receiver contact", () => {
    expect(__test__.connectionIdentity(client)).toMatchObject({
      id: "moon-mailchimp",
      account: "MoonSleep Mailchimp",
      account_contact: {
        platform: "mailchimp",
        space_id: "moon-mailchimp",
        contact_id: "moon-mailchimp",
      },
    });
  });

  it("returns the same authoritative account contact from provider health", async () => {
    const result = await __test__.health({
      ...client,
      fetchFn: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    });
    expect(result).toMatchObject({
      connected: true,
      connection_id: "moon-mailchimp",
      account: "MoonSleep Mailchimp",
      account_contact: {
        platform: "mailchimp",
        space_id: "moon-mailchimp",
        contact_id: "moon-mailchimp",
      },
    });
  });

  it("derives the Marketing datacenter from the key suffix", () => {
    expect(__test__.marketingDatacenter("abc-us20")).toBe("us20");
    expect(__test__.marketingDatacenter("abc-us20", "us99")).toBe("us99");
  });

  it("normalizes recipient identity without retaining the email", () => {
    const expectedHash = __test__.normalizedEmailHash(" Customer@Example.com ");
    const record = __test__.marketingRecipientRecord(
      client,
      { id: "campaign-1", send_time: campaignTime, settings: { subject_line: "Order update" } },
      { email_id: "recipient-1", email_address: "Customer@Example.com", activity: [{ action: "sent" }] },
    );

    expect(record.payload.metadata?.recipient_email_sha256).toBe(expectedHash);
    expect(JSON.stringify(record)).not.toContain("Customer@Example.com");
    expect(record.payload.metadata?.read_only_source).toBe(true);
    expect(record.payload.metadata?.delivery_state).toBe("attempted");
  });

  it("keeps a reported delivery on its own recipient without certifying either campaign endpoint", () => {
    const summary = { id: "campaign", send_time: campaignTime, delivery_status: { status: "delivered" } };
    const reported = { action: "delivered", provider_receipt_id: "r1", step_id: "step-1" };
    const first = { email_id: "a", email_address: "a@example.com", activity: [reported] };
    const second = { email_id: "b", email_address: "b@example.com", activity: [{ action: "sent" }] };
    const a = __test__.marketingRecipientRecord(client, summary, first);
    const b = __test__.marketingRecipientRecord(client, summary, second);
    expect(a.payload.metadata).toMatchObject({ provider_recipient_id: "a", delivery_state: "uncertain" });
    expect(b.payload.metadata).toMatchObject({ provider_recipient_id: "b", delivery_state: "attempted" });
    expect(a.payload.metadata?.campaign_record_ref).toBe(b.payload.metadata?.campaign_record_ref);
    expect(a.payload.metadata?.recipient_email_sha256).not.toBe(b.payload.metadata?.recipient_email_sha256);
    expect(a.payload.payload).toMatchObject({ activity: { activity: [reported] } });
    expect(b.payload.payload).toMatchObject({ activity: { activity: second.activity } });

    // Activity has no independently verified binding. Even a copied receipt ID
    // cannot establish delivery for another endpoint, message, account or step.
    for (const record of [
      __test__.marketingRecipientRecord(client, summary, { ...second, activity: [reported] }),
      __test__.marketingRecipientRecord(client, { id: "other", send_time: campaignTime }, first),
      __test__.marketingRecipientRecord({ ...client, connectionId: "other" }, summary, first),
      __test__.marketingRecipientRecord(client, summary, { ...first, activity: [{ ...reported, step_id: "step-2" }] }),
    ]) {
      expect(record.payload.metadata?.delivery_state).toBe("uncertain");
    }
    expect(() => __test__.marketingRecipientRecord(client, summary, { activity: [reported] }))
      .toThrow("missing recipient identity");
    expect(() => __test__.marketingRecipientRecord(client, {}, first)).toThrow("missing campaign ID");
  });

  it.each([
    [[], "uncertain"],
    [["open"], "uncertain"],
    [["click"], "uncertain"],
    [["unsubscribe"], "uncertain"],
    [["sent", "click", "open", "unsubscribe"], "attempted"],
    [["sent", "bounce", "open"], "verified_not_delivered"],
    [["sent", "rejected"], "verified_not_delivered"],
  ] as const)("classifies Marketing actions %j independently of event order", (actions, expected) => {
    const summary = { id: "c1", send_time: campaignTime, delivery_status: { status: "delivered" } };
    const events = actions.map((action) => ({ action }));
    for (const activity of [events, [...events].reverse()]) {
      const record = __test__.marketingRecipientRecord(client, summary, { email_id: "r1", activity });
      expect(record.payload.metadata?.delivery_state).toBe(expected);
      expect(record.payload.payload).toMatchObject({ activity: { activity } });
      expect(record.payload.external_record_id).toBe("mailchimp:moon-mailchimp:marketing:c1:r1");
    }
  });

  it("uses creation time for both campaign and recipient when send time is absent", async () => {
    const created = { id: "created", create_time: campaignTime };
    const sent = { id: "sent", send_time: "2026-08-14T13:00:00Z" };
    const fetchFn = async () => Response.json({ campaigns: [sent, created] });
    await expect(__test__.listAllCampaigns({ ...client, fetchFn }, daysAgo(1))).resolves.toEqual([created, sent]);
    expect(__test__.marketingCampaignRecord(client, created, {}).payload.timestamp).toBe(Date.parse(campaignTime));
    expect(__test__.marketingRecipientRecord(client, created, { email_id: "r1" }).payload.timestamp)
      .toBe(Date.parse(campaignTime));
  });

  it("stores campaign content once instead of repeating it for every recipient", () => {
    const record = __test__.marketingCampaignRecord(
      client,
      { id: "campaign-1", send_time: campaignTime, settings: { subject_line: "Order update" } },
      { plain_text: "Your order is still moving." },
    );
    expect(record.payload.external_record_id).toContain("marketing-campaign:campaign-1");
    expect(record.payload.content).toContain("Your order is still moving.");
  });

  it("projects Transactional history without retaining raw recipient email", () => {
    const record = __test__.transactionalRecord(client, {
      _id: "message-1",
      email: "customer@example.com",
      subject: "MoonSleep order update",
      state: "sent",
      ts: 1786708800,
    });

    expect(record.payload.external_record_id).toContain("transactional:message-1");
    expect(record.payload.metadata?.direction).toBe("moonsleep_to_customer");
    expect(JSON.stringify(record)).not.toContain("customer@example.com");
  });

  it("admits a capped current tail only when it overlaps the durable cursor", async () => {
    const calls: Array<{ date_from: string; date_to: string; limit: number }> = [];
    const messages = Array.from({ length: 999 }, (_, index) => ({
      _id: `message-${index}`,
      email: `customer-${index}@example.com`,
      state: "sent",
      ts: 100 + index,
    }));
    messages.push({ ...messages[0]! });
    const cappedClient = {
      ...client,
      fetchFn: async (_url: URL | RequestInfo, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body)) as {
          date_from: string;
          date_to: string;
          limit: number;
        };
        calls.push(payload);
        return new Response(JSON.stringify(messages));
      },
    };
    const emitted: unknown[] = [];
    const stats = await __test__.searchTransactionalTail(
      cappedClient,
      new Date("2026-08-17T00:00:00Z"),
      new Date("2026-08-17T04:00:00Z"),
      (record) => emitted.push(record),
      new Date(500 * 1000),
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      date_from: "2026-08-17",
      date_to: "2026-08-17",
      limit: 1000,
    });
    expect(stats).toMatchObject({
      source: "search",
      capObserved: true,
      continuityProven: true,
      historicalGapDetected: false,
      searchCandidateCount: 1000,
      emittedCount: 999,
      deduplicatedCount: 1,
      oldestMessageAt: "1970-01-01T00:01:40.000Z",
      newestMessageAt: "1970-01-01T00:18:18.000Z",
    });
    expect(emitted).toHaveLength(999);
    expect(JSON.stringify(emitted)).not.toContain("@example.com");
  });

  it("records historical debt while establishing a capped monitor bootstrap", async () => {
    const cappedClient = {
      ...client,
      fetchFn: async () => new Response(JSON.stringify(
        Array.from({ length: 1000 }, (_, index) => ({ _id: `capped-${index}`, ts: 100 + index })),
      )),
    };
    const stats = await __test__.searchTransactionalTail(
      cappedClient,
      new Date("2026-08-17T00:00:00Z"),
      new Date("2026-08-17T04:00:00Z"),
      () => undefined,
    );
    expect(stats.capObserved).toBe(true);
    expect(stats.continuityProven).toBe(false);
    expect(stats.historicalGapDetected).toBe(true);
  });

  it("fails closed when a capped current tail no longer overlaps its cursor", async () => {
    const cappedClient = {
      ...client,
      fetchFn: async () => new Response(JSON.stringify(
        Array.from({ length: 1000 }, (_, index) => ({ _id: `capped-${index}`, ts: 100 + index })),
      )),
    };
    await expect(__test__.searchTransactionalTail(
      cappedClient,
      new Date("2026-08-17T00:00:00Z"),
      new Date("2026-08-17T04:00:00Z"),
      () => undefined,
      new Date(50 * 1000),
    )).rejects.toThrow("no longer overlaps the durable cursor");
  });

  it("creates stable export evidence without retaining raw recipient email", () => {
    const row = {
      Date: "2026-08-14 12:00:00",
      "Email Address": "customer@example.com",
      Subject: "Order #1234 update",
      Status: "sent",
    };
    const hash = __test__.normalizedEmailHash(row["Email Address"]);
    const ref = __test__.transactionalExportMessageRef(row, hash, 0);
    const first = __test__.transactionalExportRecord(client, row, ref);
    const replay = __test__.transactionalExportRecord(client, row, ref);
    expect(ref).toMatch(/^export:[0-9a-f]{64}$/u);
    expect(first.payload.external_record_id).toBe(`mailchimp:moon-mailchimp:transactional:${ref}`);
    expect(first.payload.external_record_id).toBe(replay.payload.external_record_id);
    expect(first.payload.metadata?.delivery_state).toBe("attempted");
    expect(JSON.stringify(first)).not.toContain("customer@example.com");
  });

  it.each([
    ["sent", "attempted"],
    ["delivered", "uncertain"],
    ["open", "uncertain"],
    ["click", "uncertain"],
    ["unsub", "uncertain"],
    ["unsubscribe", "uncertain"],
    ["rejected", "verified_not_delivered"],
    ["bounced", "verified_not_delivered"],
  ])("retains bodyless Transactional %s evidence under the same native and export identity", (state, expected) => {
    const email = "customer@example.com";
    const native = __test__.transactionalRecord(client, { _id: "m1", email, state, ts: 100 });
    const row = { "Message ID": "m1", "Email Address": email, Date: "1970-01-01 00:01:40", Status: state };
    const hash = __test__.normalizedEmailHash(email);
    const exported = __test__.transactionalExportRecord(client, row, __test__.transactionalExportMessageRef(row, hash, 0));
    for (const record of [native, exported]) {
      expect(record.payload.external_record_id).toBe("mailchimp:moon-mailchimp:transactional:m1");
      expect(record.payload.metadata).toMatchObject({
        provider_message_id: "m1", recipient_email_sha256: hash, delivery_state: expected,
      });
    }
    expect(native.payload.payload).toEqual({ provider_message: { _id: "m1", state, ts: 100 } });
    expect(exported.payload.payload).toEqual({ provider_export_row: { "Message ID": "m1", Date: row.Date, Status: state } });
  });

  it("does not treat fallback or correlated IDs as Transactional delivery proof", () => {
    for (const record of [
      __test__.transactionalRecord(client, { email: "a@example.com", state: "delivered", ts: 100 }),
      __test__.transactionalRecord(client, { _id: "m1", state: "delivered", ts: 100 }),
      __test__.transactionalExportRecord(client, { date: "1970-01-01 00:01:40", status: "delivered" }, "m1"),
      __test__.transactionalExportRecord(client, { date: "1970-01-01 00:01:40", status: "delivered", email: "b@example.com" }, "m1"),
    ]) {
      expect(record.payload.metadata?.delivery_state).toBe("uncertain");
    }
  });

  it("keeps export identity stable across delivery-state revisions", () => {
    const sent = {
      Date: "2026-08-14 12:00:00",
      "Email Address": "customer@example.com",
      Subject: "Order #1234 update",
      Status: "sent",
    };
    const delivered = { ...sent, Status: "delivered" };
    const hash = __test__.normalizedEmailHash(sent["Email Address"]);
    expect(__test__.transactionalExportMessageRef(sent, hash, 0)).toBe(
      __test__.transactionalExportMessageRef(delivered, hash, 0),
    );
    const first = __test__.transactionalExportRecord(client, sent, "export:same");
    const revision = __test__.transactionalExportRecord(client, delivered, "export:same");
    expect(first.payload.external_record_id).toBe(revision.payload.external_record_id);
    expect(first.payload.metadata?.revision_hash).not.toBe(revision.payload.metadata?.revision_hash);
  });

  it("lands an export row that carries the provider message id under the search identity", () => {
    expect(__test__.transactionalExportMessageRef({ "Message ID": "provider-1", Status: "sent" }, "hash", 0))
      .toBe("provider-1");
    expect(__test__.transactionalExportMessageRef({ "Message ID": "provider-1", Status: "bounced" }, "hash", 3))
      .toBe("provider-1");
  });

  it("aligns the export bounds to the whole days the search covers", () => {
    expect(__test__.exportDateBounds(new Date("2026-08-12T06:30:00Z"), new Date("2026-08-17T21:53:00Z"))).toEqual({
      date_from: "2026-08-12 00:00:00",
      date_to: "2026-08-17 23:59:59",
    });
  });
});

describe("bounded activity exports", () => {
  const since = new Date("2020-01-01T00:00:00Z");
  const to = new Date("2020-01-02T00:00:00Z");
  const at = new Date("2020-01-01T12:00:00Z");

  async function withArchive(download: () => Response, fixture: StubFixture = { campaigns: [], messages: [] }) {
    const stubbed = await stubbedClient(fixture);
    stubbed.client.fetchFn = async (url, init) =>
      String(url).endsWith("/activity.zip") ? download() : fetch(url, init);
    return stubbed;
  }

  it.each([
    ["lost response", /connection reset/u],
    ["truncated JSON", SyntaxError],
    ["body read failure", /stream reset/u],
    ["gateway error", /HTTP 502/u],
  ] as const)("does not repeat an accepted export creation after a %s", async (failure, expected) => {
    const { client, stub, stateDir } = await stubbedClient({ campaigns: [], messages: [] });
    client.fetchFn = async (url, init) => {
      const response = await fetch(url, init);
      if (!String(url).endsWith("/exports/activity.json")) return response;
      // The stub has already created the job. Only its reply is lost or damaged.
      await response.body?.cancel();
      if (failure === "body read failure") {
        return new Response(new ReadableStream({
          pull(controller) { controller.error(new TypeError("stream reset")); },
        }));
      }
      if (failure === "lost response") throw new TypeError("connection reset");
      if (failure === "truncated JSON") return new Response('{"id":');
      return Response.json({}, { status: 502, headers: { "retry-after": "0" } });
    };

    await expect(__test__.exportTransactionalHistory(client, since, to, vi.fn())).rejects.toThrow(expected);
    expect(stub.calls).toEqual(["POST /api/1.0/exports/activity.json"]);
    expect(readdirSync(stateDir)).toEqual([]);
  });

  it("waits after a pending checkpoint validation and preserves the job on timeout", async () => {
    const { client } = await stubbedClient({ campaigns: [], messages: [] }, {
      transactional_export_wait_ms: 50, transactional_export_poll_ms: 100,
    });
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ id: "active" }))
      .mockImplementation(async () => Response.json({ state: "working" }));
    client.fetchFn = fetchFn;
    vi.useFakeTimers();
    try {
      for (const attempts of [2, 1]) {
        const pending = expect(__test__.exportTransactionalHistory(client, since, to, vi.fn()))
          .rejects.toThrow("export is still pending: active");
        await vi.advanceTimersByTimeAsync(50);
        await pending;
        expect(fetchFn).toHaveBeenCalledTimes(attempts);
        expect(String(fetchFn.mock.lastCall![0])).toMatch(/\/exports\/info\.json$/u);
        fetchFn.mockClear();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries transient status and Marketing reads without starting another export", async () => {
    const stubbed = await stubbedClient({ campaigns: [], messages: [] });
    const attempts = new Map<string, number>();
    stubbed.client.fetchFn = async (url, init) => {
      const path = new URL(String(url)).pathname;
      const count = (attempts.get(path) ?? 0) + 1;
      attempts.set(path, count);
      if (count === 1 && (path.endsWith("/exports/info.json") || path.endsWith("/campaigns"))) {
        return Response.json({}, { status: 503, headers: { "retry-after": "0" } });
      }
      return fetch(url, init);
    };
    await backfill(stubbed, since, to);
    expect(attempts.get("/api/1.0/exports/activity.json")).toBe(1);
    expect(attempts.get("/api/1.0/exports/info.json")).toBe(2);
    expect(attempts.get("/3.0/campaigns")).toBe(2);
  });

  it.each([
    [undefined, 3],
    ["1", 3],
    ["9", 0],
  ] as const)("cancels the download at its byte bound with content-length %s", async (length, expectedPulls) => {
    const cancel = vi.fn();
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      controller.enqueue(new Uint8Array(4));
      if (pull.mock.calls.length === 5) controller.close();
    });
    const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
    const fetchFn = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      new Response(body, { headers: length ? { "content-length": length } : {} }));
    const chunks = __test__.activityCsvChunks({ ...client, fetchFn }, "https://example.com/export.zip", {
      download: 8, expanded: 1024,
    });
    await expect(buffer(chunks)).rejects.toThrow("export exceeds the configured byte bound");
    expect(pull).toHaveBeenCalledTimes(expectedPulls);
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchFn.mock.calls[0]![1]!.signal!.aborted).toBe(true);
  });

  it("skips unrelated deflated files even when their contents cannot be inflated", async () => {
    const archive = zipSync({
      "inactivity.csv": new Uint8Array(8 * 1024 * 1024),
      "reports/activity.csv": strToU8("Date,Subject\n2020-01-01 12:00:00,Selected\n"),
      "extra.txt": [new Uint8Array(160_000), { level: 0 }],
    });
    // Reserved DEFLATE block type in the first entry. Any attempt to inflate it fails.
    archive[30 + "inactivity.csv".length] = 0x07;
    const stubbed = await withArchive(() => new Response(archive));
    const records = await backfill(stubbed, since, to);
    expect(records).toMatchObject([{ payload: { content: "Selected", timestamp: at.getTime() } }]);
  });

  it.each([false, true])("bounds expanded bytes even with a false ZIP size (%s)", async (lie) => {
    const archive = zipSync({ "activity.csv": new Uint8Array(1024 * 1024) });
    if (lie) new DataView(archive.buffer).setUint32(22, 1, true);
    // With a false header the limit must still hold across many inflate calls.
    let offset = 0;
    const body = new ReadableStream({
      pull(controller) {
        controller.enqueue(archive.subarray(offset, offset + 64));
        offset += 64;
        if (offset >= archive.length) controller.close();
      },
    });
    const chunks = __test__.activityCsvChunks({
      ...client, fetchFn: async () => new Response(body),
    }, "https://example.com/export.zip", { download: archive.length, expanded: 512 * 1024 });
    await expect(buffer(chunks)).rejects.toThrow("activity.csv exceeds the expanded byte bound");
    expect(offset).toBeLessThan(archive.length);
  });

  it("fails closed if the ZIP ends after the CSV but before the directory trailer", async () => {
    const archive = zipSync({ "activity.csv": strToU8("Date,Subject\n2020-01-01 12:00:00,First\n") });
    const stubbed = await withArchive(() => new Response(archive.subarray(0, -22)));
    const emit = vi.fn();
    await expect(__test__.exportTransactionalHistory(stubbed.client, since, to, emit))
      .rejects.toThrow("Incomplete Mailchimp export ZIP");
    expect(emit).not.toHaveBeenCalled();
  });

  it("rejects malformed CSV after a valid row without leaking it into output or receipts", async () => {
    const csv = 'Date,Email Address,Subject\n2020-01-01 12:00:00,a@example.com,First\n2020-01-01,b@example.com,"open';
    const stubbed = await withArchive(() => new Response(zipSync({ "activity.csv": strToU8(csv) })));
    const emit = vi.fn();
    await expect(__test__.ingestWindow(stubbed.client, { since, to }, emit, backfillMode))
      .rejects.toThrow(/quote/iu);
    expect(emit).not.toHaveBeenCalled();
    const receipt = receipts(stubbed.stateDir)[0];
    expect(receipt).toMatchObject({ result: "failed", total_emitted_count: 0 });
    expect(JSON.stringify(receipt)).not.toContain("@example.com");
  });

  it.each([
    ["blank date", ",private-marker,sent", "invalid timestamp"],
    ["junk date", "private-marker,Second,sent", "invalid timestamp"],
    ["missing cell", "2020-01-01 13:00:00,private-marker", "invalid CSV row"],
    ["extra cell", "2020-01-01 13:00:00,Second,sent,private-marker", "invalid CSV row"],
  ] as const)("rejects %s after a good row and replays the corrected export deterministically", async (_, badRow, reason) => {
    let second: string = badRow;
    const { client } = await withArchive(() => {
      const csv = `Date,Subject,Status\n2020-01-01 12:00:00,First,sent\n${second}\n`;
      return new Response(zipSync({ "activity.csv": strToU8(csv) }));
    });
    const emit = vi.fn();
    const emittedIds = new Set<string>();
    const failure = await __test__.exportTransactionalHistory(client, since, to, emit, {
      emittedIds, coverage: { minimumRows: 2, reason: "search_cap" },
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ message: `Mailchimp Transactional export has an ${reason}` });
    expect(JSON.stringify(failure)).not.toContain("private-marker");
    expect(emit).not.toHaveBeenCalled();
    expect(emittedIds.size).toBe(0);

    second = "2020-01-01 13:00:00,Second,sent";
    const stats = await __test__.exportTransactionalHistory(client, since, to, emit, { emittedIds });
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emittedIds.size).toBe(2);
    const replay = vi.fn();
    await expect(__test__.exportTransactionalHistory(client, since, to, replay)).resolves.toEqual(stats);
    expect(replay.mock.calls).toEqual(emit.mock.calls);
  });

  it("reads lower-case date as UTC unless an explicit offset is supplied", async () => {
    const csv = "date,subject\n2020-01-01 12:00:00,UTC\n2020-01-01T07:00:00-05:00,Offset\n";
    const { client } = await withArchive(() => new Response(zipSync({ "activity.csv": strToU8(csv) })));
    const times: number[] = [];
    const stats = await __test__.exportTransactionalHistory(client, since, to, (record) => {
      times.push(record.payload.timestamp);
    });
    expect(times).toEqual([at.getTime(), at.getTime()]);
    expect(stats).toMatchObject({ oldestRowAt: at.toISOString(), newestRowAt: at.toISOString() });
  });

  it("does not publish records or reserve ids on inadequate coverage, and reuses the export on retry", async () => {
    const archive = zipSync({ "activity.csv": strToU8("Date,Subject\n2020-01-01 12:00:00,First\n") });
    const stubbed = await withArchive(() => new Response(archive));
    const emit = vi.fn();
    const emittedIds = new Set<string>();
    await expect(__test__.exportTransactionalHistory(stubbed.client, since, to, emit, {
      coverage: { minimumRows: 2, reason: "search_cap" }, emittedIds,
    })).rejects.toThrow("export does not cover the window");
    expect(emit).not.toHaveBeenCalled();
    expect(emittedIds.size).toBe(0);
    await __test__.exportTransactionalHistory(stubbed.client, since, to, emit, { emittedIds });
    expect(emit).toHaveBeenCalledOnce();
    expect(emittedIds.size).toBe(1);
    expect(stubbed.stub.calls.filter((call) => call.endsWith("/exports/activity.json"))).toHaveLength(1);
  });

  it("counts over 150,000 rows and includes deduplicated timestamps in both extrema", async () => {
    const csv = "Message ID,Date\n" + "same,2020-01-01 12:00:00\n".repeat(150_001)
      + "same,2020-01-01 19:00:00\nsame,2020-01-01 03:00:00\n";
    const archive = zipSync({ "activity.csv": strToU8(csv) });
    const stubbed = await withArchive(() => new Response(archive));
    const emit = vi.fn();
    const stats = await __test__.exportTransactionalHistory(stubbed.client, since, to, emit);
    expect(emit).toHaveBeenCalledOnce();
    expect(stats).toMatchObject({
      rowCount: 150_003, emittedCount: 1, deduplicatedCount: 150_002,
      oldestRowAt: "2020-01-01T03:00:00.000Z", newestRowAt: "2020-01-01T19:00:00.000Z",
    });
  }, 30_000);

  it("tracks search extrema before deduplication even if the provider ignores the cap", async () => {
    const body = '[{"_id":"same","ts":3},' + '{"_id":"same","ts":2},'.repeat(150_001) + '{"_id":"same","ts":1}]';
    const stats = await __test__.searchTransactional({
      ...client, fetchFn: async () => new Response(body),
    }, since, to);
    expect(stats).toMatchObject({
      candidateCount: 150_003, capObserved: true,
      oldestMessageAt: "1970-01-01T00:00:01.000Z", newestMessageAt: "1970-01-01T00:00:03.000Z",
    });
    expect(stats.records.size).toBe(1);
  }, 30_000);

  it.each(["\n", "\r\n"])("preserves record bytes, duplicate ordinals and receipt digest with %j delimiters", async (eol) => {
    const duplicate = '2020-01-01 12:00:00,a@example.com,"A, ""quoted"" 🌙\r\nsecond line",sent';
    const csv = [
      "\uFEFFDate,Email Address,Subject,Status",
      "2020-01-01 15:00:00,b@example.com,Later,bounced",
      duplicate, "", duplicate, duplicate,
      "2020-01-01 09:00:00,c@example.com,Earlier,sent",
    ].join(eol);
    const archive = zipSync({ "nested/activity.csv": strToU8(csv) }, { level: 0 });
    const stubbed = await withArchive(() => new Response(new ReadableStream({
      start(controller) {
        for (const byte of archive) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    })), {
      campaigns: [campaign("tie", at, 1)],
      messages: [message(1, at, { email: "a@example.com", subject: 'A, "quoted" 🌙\r\nsecond line' })],
    });
    const emitted = await backfill(stubbed, since, to);
    const receipt = receipts(stubbed.stateDir)[0]!;
    const bytes = emitted.map((record) => JSON.stringify(record) + "\n").join("");
    // Golden JSONL and sorted-identity digest from the pre-streaming adapter.
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      "9e266cba9a8f417b0b82963de4c83f3fd7ecb590444b4e7891dbc51abed4a14b",
    );
    expect(receipt.output_digest).toBe("e0ab80e3e9e21929bf7f319b1083bbc281f2db2bff0f94f01e1de1f5d51e41ad");
    const row = {
      Date: "2020-01-01 12:00:00", "Email Address": "a@example.com",
      Subject: 'A, "quoted" 🌙\r\nsecond line', Status: "sent",
    };
    const hash = __test__.normalizedEmailHash(row["Email Address"]);
    expect(ids(emitted).slice(1, 6)).toEqual([
      "mailchimp:moon-mailchimp:transactional:msg-1",
      ...[1, 2].map((ordinal) =>
        `mailchimp:moon-mailchimp:transactional:${__test__.transactionalExportMessageRef(row, hash, ordinal)}`),
      "mailchimp:moon-mailchimp:marketing-campaign:tie",
      "mailchimp:moon-mailchimp:marketing:tie:tie-r0",
    ]);
    expect(bytes).not.toContain("@example.com");
    expect(JSON.stringify(receipt)).not.toContain("@example.com");
    expect(receipt).toMatchObject({
      transactional_export_row_count: 5,
      transactional_export_search_matched_count: 1,
      transactional_oldest_message_at: "2020-01-01T09:00:00.000Z",
      transactional_newest_message_at: "2020-01-01T15:00:00.000Z",
    });
  });
});

describe("explicit backfill windows", () => {
  it("uses the search inside the horizon and lands every record under its provider id", async () => {
    const stubbed = await stubbedClient({
      campaigns: [campaign("c1", daysAgo(3), 3), campaign("c2", daysAgo(2), 2), campaign("old", daysAgo(40), 5)],
      messages: [message(1, daysAgo(2)), message(2, daysAgo(1)), message(3, daysAgo(60))],
    });
    const emitted = await backfill(stubbed, daysAgo(5), new Date());

    expect(ids(emitted).sort()).toEqual([
      "mailchimp:moon-mailchimp:marketing-campaign:c1",
      "mailchimp:moon-mailchimp:marketing:c1:c1-r0",
      "mailchimp:moon-mailchimp:marketing:c1:c1-r1",
      "mailchimp:moon-mailchimp:marketing:c1:c1-r2",
      "mailchimp:moon-mailchimp:marketing-campaign:c2",
      "mailchimp:moon-mailchimp:marketing:c2:c2-r0",
      "mailchimp:moon-mailchimp:marketing:c2:c2-r1",
      "mailchimp:moon-mailchimp:transactional:msg-1",
      "mailchimp:moon-mailchimp:transactional:msg-2",
    ].sort());
    expect(isNonDecreasing(timestamps(emitted))).toBe(true);
    expect(stubbed.stub.calls.some((call) => call.includes("/exports/"))).toBe(false);
    expect(JSON.stringify(emitted)).not.toContain("@example.com");
    expect(receipts(stubbed.stateDir)).toEqual([
      expect.objectContaining({
        contract_version: "nexus_mailchimp_ingestion_run_v3",
        result: "succeeded",
        mode: "backfill",
        campaign_count: 2,
        campaign_record_count: 2,
        recipient_record_count: 5,
        transactional_source: "search",
        transactional_export_reason: null,
        transactional_search_candidate_count: 2,
        transactional_emitted_count: 2,
        total_emitted_count: 9,
      }),
    ]);
  });

  it("uses the activity export beyond the search horizon and reuses search identities for rows it saw", async () => {
    const stubbed = await stubbedClient({
      campaigns: [campaign("c1", daysAgo(45), 2)],
      messages: [
        message(1, daysAgo(45)), message(2, daysAgo(44)),
        message(3, daysAgo(2), { state: "delivered" }), message(4, daysAgo(1)),
      ],
      search: { horizon_days: 7 },
    });
    const emitted = await backfill(stubbed, daysAgo(60), new Date());

    const transactional = ids(emitted).filter((id) => id.includes(":transactional:"));
    expect(transactional).toHaveLength(4);
    expect(transactional.filter((id) => /:transactional:msg-[34]$/u.test(id))).toHaveLength(2);
    expect(transactional.filter((id) => /:transactional:export:[0-9a-f]{64}$/u.test(id))).toHaveLength(2);
    expect(new Set(transactional).size).toBe(4);
    expect(emitted.find(({ payload }) => payload.external_record_id.endsWith(":transactional:msg-3"))
      ?.payload.metadata).toMatchObject({ provider_message_id: "msg-3", delivery_state: "uncertain" });
    expect(stubbed.stub.calls).toContain("POST /api/1.0/exports/activity.json");
    expect(receipts(stubbed.stateDir)[0]).toMatchObject({
      result: "succeeded",
      transactional_source: "export",
      transactional_export_reason: "beyond_search_horizon",
      transactional_export_id: "export-1",
      transactional_search_candidate_count: 2,
      transactional_export_row_count: 4,
      transactional_export_search_matched_count: 2,
      transactional_emitted_count: 4,
      transactional_deduplicated_count: 0,
      total_emitted_count: 7,
    });
  });

  it("falls back to the export when the search cap would truncate the window", async () => {
    const recent = Array.from({ length: 1000 }, (_, index) => message(index, new Date(Date.now() - index * 60_000)));
    const older = Array.from({ length: 5 }, (_, index) => message(2000 + index, daysAgo(3)));
    const stubbed = await stubbedClient({ campaigns: [], messages: [...recent, ...older] });
    const emitted = await backfill(stubbed, daysAgo(5), new Date());

    expect(emitted).toHaveLength(1005);
    expect(new Set(ids(emitted)).size).toBe(1005);
    expect(ids(emitted).filter((id) => id.includes(":transactional:export:"))).toHaveLength(5);
    expect(receipts(stubbed.stateDir)[0]).toMatchObject({
      transactional_source: "export",
      transactional_export_reason: "search_cap",
      transactional_search_cap_observed: true,
      transactional_search_candidate_count: 1000,
      transactional_export_row_count: 1005,
      transactional_export_search_matched_count: 1000,
    });
  });

  it("fails closed with the reason when the export no longer covers a window the search still sees", async () => {
    const stubbed = await stubbedClient({
      campaigns: [campaign("c1", daysAgo(20), 1)],
      messages: [message(1, daysAgo(20)), message(2, daysAgo(19))],
      export: { retained_rows: 1 },
    });
    await expect(backfill(stubbed, daysAgo(30), new Date())).rejects.toThrow(
      "export does not cover the window (beyond_search_horizon): the export returned 1 rows but the search found 2 messages",
    );
    expect(receipts(stubbed.stateDir)[0]).toMatchObject({
      result: "failed",
      error_class: "Error",
      campaign_record_count: 0,
      recipient_record_count: 0,
      transactional_source: null,
      total_emitted_count: 0,
    });
  });

  it("emits both sources in non-decreasing timestamp order whatever order the provider lists campaigns", async () => {
    const base = Math.floor(daysAgo(45).getTime() / 1000) * 1000;
    const at = (offsetMs: number) => new Date(base + offsetMs);
    const stubbed = await stubbedClient({
      campaigns: [campaign("later", at(DAY_MS), 1), campaign("earlier", at(0), 2)],
      messages: [message(1, at(-60_000)), message(2, at(DAY_MS + 60_000)), message(3, at(30 * DAY_MS))],
      search: { horizon_days: 7 },
    });
    const emitted = await backfill(stubbed, daysAgo(60), new Date());

    expect(ids(emitted)).toEqual([
      expect.stringMatching(/:transactional:export:[0-9a-f]{64}$/u),
      "mailchimp:moon-mailchimp:marketing-campaign:earlier",
      "mailchimp:moon-mailchimp:marketing:earlier:earlier-r0",
      "mailchimp:moon-mailchimp:marketing:earlier:earlier-r1",
      "mailchimp:moon-mailchimp:marketing-campaign:later",
      "mailchimp:moon-mailchimp:marketing:later:later-r0",
      expect.stringMatching(/:transactional:export:[0-9a-f]{64}$/u),
      expect.stringMatching(/:transactional:export:[0-9a-f]{64}$/u),
    ]);
    expect(isNonDecreasing(timestamps(emitted))).toBe(true);
  });

  it("uses a provider message id column when the export carries one", async () => {
    const stubbed = await stubbedClient({
      campaigns: [],
      messages: [message(1, daysAgo(20)), message(2, daysAgo(19))],
      search: { horizon_days: 7 },
      export: { message_id_column: true },
    });
    const emitted = await backfill(stubbed, daysAgo(30), new Date());
    expect(ids(emitted).sort()).toEqual([
      "mailchimp:moon-mailchimp:transactional:msg-1",
      "mailchimp:moon-mailchimp:transactional:msg-2",
    ]);
    expect(emitted[0]!.payload.metadata?.provider_export_id).toBeUndefined();
    expect(receipts(stubbed.stateDir)[0]).toMatchObject({ transactional_export_id: "export-1" });
  });

  it("emits an export row identically whichever export served it", async () => {
    const stubbed = await stubbedClient({
      campaigns: [],
      messages: [message(1, daysAgo(30)), message(2, daysAgo(25))],
    });
    const wide = await backfill(stubbed, daysAgo(40), daysAgo(20));
    const narrow = await backfill(stubbed, daysAgo(28), daysAgo(20));

    expect(stubbed.stub.calls.filter((call) => call === "POST /api/1.0/exports/activity.json")).toHaveLength(2);
    expect(receipts(stubbed.stateDir).map((receipt) => receipt.transactional_export_id)).toEqual(["export-1", "export-2"]);
    expect(narrow).toHaveLength(1);
    expect(narrow[0]).toEqual(wide.find((record) => record.payload.external_record_id === narrow[0]!.payload.external_record_id));
  });

  it("replays a window identically and reuses the export checkpoint", async () => {
    const stubbed = await stubbedClient({
      campaigns: [campaign("c1", daysAgo(30), 2)],
      messages: [message(1, daysAgo(30))],
      export: { pending_polls: 1 },
    }, { transactional_export_poll_ms: 10 });
    const first = await backfill(stubbed, daysAgo(40), daysAgo(20));
    const beforeReplay = stubbed.stub.calls.length;
    const second = await backfill(stubbed, daysAgo(40), daysAgo(20));

    expect(ids(second)).toEqual(ids(first));
    expect(stubbed.stub.calls.slice(beforeReplay).filter((call) => call.endsWith("/exports/info.json"))).toHaveLength(1);
    expect(stubbed.stub.calls.filter((call) => call === "POST /api/1.0/exports/activity.json")).toHaveLength(1);
    const [one, two] = receipts(stubbed.stateDir);
    expect(one?.output_digest).toBe(two?.output_digest);
    expect(two).toMatchObject({ transactional_export_id: "export-1", transactional_emitted_count: 1 });
  });

  it("replaces a checkpointed export the provider no longer knows", async () => {
    const stubbed = await stubbedClient({
      campaigns: [],
      messages: [message(1, daysAgo(30))],
    });
    const bounds = __test__.exportDateBounds(daysAgo(40), daysAgo(20));
    const checkpointPath = join(
      stubbed.stateDir,
      `transactional-export-${createHash("sha256").update(`${client.connectionId}\n${bounds.date_from}\n${bounds.date_to}`).digest("hex")}.json`,
    );
    writeFileSync(checkpointPath, JSON.stringify({ export_id: "expired-export", since: bounds.date_from, to: bounds.date_to }));

    const emitted = await backfill(stubbed, daysAgo(40), daysAgo(20));

    expect(emitted).toHaveLength(1);
    expect(stubbed.stub.calls.filter((call) => call === "POST /api/1.0/exports/activity.json")).toHaveLength(1);
    expect(JSON.parse(readFileSync(checkpointPath, "utf8"))).toMatchObject({ export_id: "export-1" });
    expect(receipts(stubbed.stateDir)[0]).toMatchObject({ result: "succeeded", transactional_export_id: "export-1" });
  });

  it("honours a longer configured search horizon", async () => {
    const stubbed = await stubbedClient({
      campaigns: [],
      messages: [message(1, daysAgo(20))],
    }, { transactional_search_horizon_days: 30 });
    await backfill(stubbed, daysAgo(25), new Date());
    expect(receipts(stubbed.stateDir)[0]).toMatchObject({
      transactional_source: "search",
      transactional_search_horizon_days: 30,
    });
  });
});

describe("records.backfill.stage", () => {
  // Two campaigns and a Transactional window the export must serve, listed by the
  // provider newest first; explicit second-aligned timestamps keep the order exact.
  function stagedFixture(): StubFixture {
    const base = Math.floor(daysAgo(45).getTime() / 1000) * 1000;
    const at = (offsetMs: number) => new Date(base + offsetMs);
    return {
      campaigns: [campaign("c2", at(DAY_MS), 2), campaign("c1", at(0), 3)],
      messages: [message(1, at(-60 * 60_000)), message(2, at(DAY_MS + 60 * 60_000)), message(3, daysAgo(2)), message(4, daysAgo(1))],
      search: { horizon_days: 7 },
    };
  }

  it("stages the window as chunk files the runtime imports, identical to the streamed records", async () => {
    const stubbed = await stubbedClient(stagedFixture(), { backfill_stage_chunk_records: 4 });
    const stageDir = stageDirectory();
    const since = daysAgo(60);
    const to = new Date();

    const manifest = await __test__.stageBackfillWindow(stubbed.client, {
      since: since.toISOString(),
      to: to.toISOString(),
      stage_dir: stageDir,
    });

    expect(manifest).toMatchObject({
      version: 1,
      format: "jsonl_files",
      stage_dir: stageDir,
      manifest_path: join(stageDir, "manifest.json"),
      totals: { records: 11 },
      mailchimp: {
        window: { since: since.toISOString(), to: to.toISOString() },
        chunk_records: 4,
        complete: true,
        cursor: { last_record_id: "mailchimp:moon-mailchimp:transactional:msg-4", campaign_id: null },
      },
    });
    expect(manifest.chunks.map((chunk) => [chunk.path, chunk.records])).toEqual([
      [join(stageDir, "chunk-00000.jsonl"), 4],
      [join(stageDir, "chunk-00001.jsonl"), 4],
      [join(stageDir, "chunk-00002.jsonl"), 3],
    ]);
    expect(JSON.parse(readFileSync(manifest.manifest_path, "utf8"))).toEqual(manifest);
    expect(readdirSync(stageDir).sort()).toEqual(["chunk-00000.jsonl", "chunk-00001.jsonl", "chunk-00002.jsonl", "manifest.json"]);

    const staged = manifest.chunks.flatMap((chunk) => {
      const lines = chunkLines(chunk.path);
      expect(lines).toHaveLength(chunk.records);
      expect(chunk.first_record_id).toBe(lines[0]!.payload.external_record_id);
      expect(chunk.last_record_id).toBe(lines.at(-1)!.payload.external_record_id);
      expect(chunk.first_timestamp_ms).toBe(Math.min(...timestamps(lines)));
      expect(chunk.last_timestamp_ms).toBe(Math.max(...timestamps(lines)));
      return lines;
    });
    expect(ids(staged)).toEqual([
      expect.stringMatching(/:transactional:export:[0-9a-f]{64}$/u),
      "mailchimp:moon-mailchimp:marketing-campaign:c1",
      "mailchimp:moon-mailchimp:marketing:c1:c1-r0",
      "mailchimp:moon-mailchimp:marketing:c1:c1-r1",
      "mailchimp:moon-mailchimp:marketing:c1:c1-r2",
      "mailchimp:moon-mailchimp:marketing-campaign:c2",
      "mailchimp:moon-mailchimp:marketing:c2:c2-r0",
      "mailchimp:moon-mailchimp:marketing:c2:c2-r1",
      expect.stringMatching(/:transactional:export:[0-9a-f]{64}$/u),
      "mailchimp:moon-mailchimp:transactional:msg-3",
      "mailchimp:moon-mailchimp:transactional:msg-4",
    ]);
    expect(isNonDecreasing(timestamps(staged))).toBe(true);
    expect(staged.map((record) => record.payload.metadata?.revision_hash)).not.toContain(undefined);
    for (const chunk of manifest.chunks) expect(readFileSync(chunk.path, "utf8")).not.toContain("@example.com");

    // The streamed path emits the same records in the same order and reuses the export.
    const streamed = await backfill(stubbed, since, to);
    expect(ids(streamed)).toEqual(ids(staged));
    expect(stubbed.stub.calls.filter((call) => call === "POST /api/1.0/exports/activity.json")).toHaveLength(1);
    const [stagedReceipt, streamedReceipt] = receipts(stubbed.stateDir);
    expect(stagedReceipt).toMatchObject({
      contract_version: "nexus_mailchimp_ingestion_run_v3",
      result: "succeeded",
      mode: "backfill",
      transport: "staged",
      stage_chunk_records: 4,
      stage_chunk_count: 3,
      campaign_count: 2,
      campaign_record_count: 2,
      recipient_record_count: 5,
      transactional_source: "export",
      transactional_export_reason: "beyond_search_horizon",
      transactional_export_row_count: 4,
      transactional_emitted_count: 4,
      total_emitted_count: 11,
    });
    expect(streamedReceipt).toMatchObject({ transport: "stream", total_emitted_count: 11 });
    expect(streamedReceipt?.output_digest).toBe(stagedReceipt?.output_digest);
  });

  it("stages the same window twice with identical chunks", async () => {
    const stubbed = await stubbedClient(stagedFixture(), { backfill_stage_chunk_records: 4 });
    const payload = { since: daysAgo(60).toISOString(), to: new Date().toISOString() };
    const first = await __test__.stageBackfillWindow(stubbed.client, { ...payload, stage_dir: stageDirectory() });
    const second = await __test__.stageBackfillWindow(stubbed.client, { ...payload, stage_dir: stageDirectory() });

    const contents = (manifest: typeof first) => manifest.chunks.map((chunk) => readFileSync(chunk.path, "utf8"));
    expect(contents(second)).toEqual(contents(first));
    expect(second.chunks.map((chunk) => chunk.records)).toEqual(first.chunks.map((chunk) => chunk.records));
    expect(stubbed.stub.calls.filter((call) => call === "POST /api/1.0/exports/activity.json")).toHaveLength(1);
    const [one, two] = receipts(stubbed.stateDir);
    expect(one?.output_digest).toBe(two?.output_digest);
  });

  it("stages into a fresh temporary directory when stage_dir is omitted", async () => {
    const stubbed = await stubbedClient({ campaigns: [campaign("c1", daysAgo(3), 1)], messages: [] });
    const manifest = await __test__.stageBackfillWindow(stubbed.client, { since: daysAgo(5).toISOString() });
    cleanups.push(() => rmSync(manifest.stage_dir, { recursive: true, force: true }));

    expect(realpathSync(manifest.stage_dir).startsWith(realpathSync(tmpdir()))).toBe(true);
    expect(manifest.totals.records).toBe(2);
    expect(existsSync(manifest.manifest_path)).toBe(true);
  });

  it("refuses a stage_dir that already holds files before reading anything", async () => {
    const stubbed = await stubbedClient({ campaigns: [], messages: [] });
    const stageDir = stageDirectory();
    writeFileSync(join(stageDir, "manifest.json"), "{}");
    await expect(__test__.stageBackfillWindow(stubbed.client, { since: daysAgo(5).toISOString(), stage_dir: stageDir }))
      .rejects.toThrow("stage_dir must be an empty directory");
    expect(stubbed.stub.calls).toEqual([]);
    expect(readdirSync(stubbed.stateDir)).toEqual([]);
  });

  it("keeps the manifest truthful when the window fails part way", async () => {
    const stubbed = await stubbedClient(stagedFixture(), { backfill_stage_chunk_records: 4 });
    const stageDir = stageDirectory();
    const failing = {
      ...stubbed.client,
      fetchFn: async (url: URL | RequestInfo, init?: RequestInit) =>
        String(url).includes("/campaigns/c2/content")
          ? new Response(JSON.stringify({ detail: "campaign content unavailable" }), { status: 404 })
          : await fetch(url, init),
    };

    await expect(__test__.stageBackfillWindow(failing, {
      since: daysAgo(60).toISOString(),
      to: new Date().toISOString(),
      stage_dir: stageDir,
    })).rejects.toThrow("Mailchimp read failed: campaign content unavailable");

    const manifest = JSON.parse(readFileSync(join(stageDir, "manifest.json"), "utf8")) as {
      chunks: Array<{ path: string; records: number }>;
      totals: { records: number };
      mailchimp: { complete: boolean; cursor: { last_record_id: string; campaign_id: string } };
    };
    expect(manifest.chunks.map((chunk) => [chunk.path, chunk.records])).toEqual([[join(stageDir, "chunk-00000.jsonl"), 4]]);
    expect(manifest.totals.records).toBe(4);
    expect(manifest.mailchimp).toMatchObject({
      complete: false,
      cursor: { last_record_id: "mailchimp:moon-mailchimp:marketing:c1:c1-r2", campaign_id: "c1" },
    });
    expect(chunkLines(join(stageDir, "chunk-00001.jsonl"))).toHaveLength(1);
    expect(receipts(stubbed.stateDir)[0]).toMatchObject({
      result: "failed",
      transport: "staged",
      stage_chunk_count: 2,
      campaign_record_count: 1,
      recipient_record_count: 3,
      total_emitted_count: 5,
    });
  });
});

describe("mailchimp.backfill.plan", () => {
  it("reports the campaigns, the estimates, and the transactional path without creating an export", async () => {
    const stubbed = await stubbedClient({
      campaigns: [campaign("big", daysAgo(100), 2500), campaign("small", daysAgo(50), 15), campaign("later", daysAgo(1), 3)],
      messages: [message(1, daysAgo(2))],
    });
    const plan = await __test__.planBackfillWindow(stubbed.client, {
      since: daysAgo(120).toISOString(),
      to: daysAgo(10).toISOString(),
    });

    expect(plan).toMatchObject({
      campaign_count: 2,
      campaigns: [
        expect.objectContaining({ id: "big", emails_sent: 2500, record_count: 2501, read_calls: 4 }),
        expect.objectContaining({ id: "small", emails_sent: 15, record_count: 16, read_calls: 2 }),
      ],
      estimated_record_count: 2517,
      estimated_read_calls: 1 + 6 + 1 + 3,
      transactional: {
        path: "export",
        export_reason: "beyond_search_horizon",
        search_candidate_count: 0,
        search_cap_observed: false,
        search_horizon_days: 7,
        within_search_horizon: false,
        export_window: __test__.exportDateBounds(daysAgo(120), daysAgo(10)),
        export_requested: false,
      },
      mutates_remote: false,
    });
    expect(stubbed.stub.calls.some((call) => call.includes("/exports/"))).toBe(false);
    expect(readdirSync(stubbed.stateDir)).toEqual([]);
  });

  it("plans a recent uncapped window on the search path", async () => {
    const stubbed = await stubbedClient({ campaigns: [], messages: [message(1, daysAgo(1))] });
    const plan = await __test__.planBackfillWindow(stubbed.client, { since: daysAgo(3).toISOString() });
    expect(plan.transactional).toMatchObject({ path: "search", export_reason: null, search_candidate_count: 1 });
    expect(plan.estimated_record_count).toBe(1);
  });

  it("rejects an unusable window before reading anything", async () => {
    const stubbed = await stubbedClient({ campaigns: [], messages: [] });
    await expect(__test__.planBackfillWindow(stubbed.client, { since: "yesterday" })).rejects.toThrow(
      "since must be an ISO 8601 date",
    );
    await expect(__test__.planBackfillWindow(stubbed.client, {
      since: daysAgo(1).toISOString(),
      to: daysAgo(2).toISOString(),
    })).rejects.toThrow("to must be later than since");
    expect(stubbed.stub.calls).toEqual([]);
  });
});

describe("runtime-owned monitor checkpoint (P-9.2)", () => {
  it("reads the cursor from the injected checkpoint and emits the advance as a checkpoint line", () => {
    const emitted: Array<{ scope: string; key: string; value: unknown }> = [];
    const managed = {
      ...client,
      checkpoints: { "monitor/transactional": { completed_through: "2026-09-07T20:23:44.740Z" } },
      emitCheckpoint: (checkpoint: { scope: string; key: string; value: unknown }) => {
        emitted.push(checkpoint);
      },
    };
    expect(__test__.readMonitorCursor(managed)?.toISOString()).toBe("2026-09-07T20:23:44.740Z");
    __test__.writeMonitorCursor(managed, new Date("2026-09-07T22:42:13.376Z"));
    expect(emitted).toEqual([
      {
        scope: "monitor",
        key: "transactional",
        value: { completed_through: "2026-09-07T22:42:13.376Z" },
      },
    ]);
    // The in-process view advanced with the line; the runtime injects the row next spawn.
    expect(__test__.readMonitorCursor(managed)?.toISOString()).toBe("2026-09-07T22:42:13.376Z");
    // No file: the runtime owns the row.
    expect(process.env.NEXUS_ADAPTER_STATE_DIR).toBeUndefined();
  });

  it("treats a managed runtime without a row as the same cold start, and keeps the file path otherwise", () => {
    const cold = { ...client, checkpoints: {}, emitCheckpoint: () => undefined };
    expect(__test__.readMonitorCursor(cold)).toBeUndefined();
    const stateDir = mkdtempSync(join(tmpdir(), "mailchimp-cursor-"));
    process.env.NEXUS_ADAPTER_STATE_DIR = stateDir;
    try {
      const legacy = { ...client };
      expect(__test__.readMonitorCursor(legacy)).toBeUndefined();
      __test__.writeMonitorCursor(legacy, new Date("2026-09-07T22:42:13.376Z"));
      expect(__test__.readMonitorCursor(legacy)?.toISOString()).toBe("2026-09-07T22:42:13.376Z");
      expect(readdirSync(stateDir).some((name) => name.startsWith("transactional-monitor-"))).toBe(true);
    } finally {
      delete process.env.NEXUS_ADAPTER_STATE_DIR;
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("Transactional search continuity", () => {
  async function searchWindow(mode: "monitor" | "backfill") {
    const { client, stateDir } = await stubbedClient({ campaigns: [], messages: [] });
    const last = daysAgo(1);
    const controller = new AbortController();
    const monitored = {
      ...client,
      fetchFn: vi.fn(client.fetchFn),
      checkpoints: { "monitor/transactional": { completed_through: last.toISOString() } },
      emitCheckpoint: vi.fn(() => controller.abort()),
    };
    const emit = vi.fn();
    const run = () => mode === "monitor"
      ? __test__.monitor({ client: monitored, signal: controller.signal }, emit)
      : __test__.ingestWindow(monitored, { since: last, to: new Date() }, emit, backfillMode);
    return { monitored, stateDir, last, emit, run };
  }

  it.each([
    ["HTTP 204", new Response(null, { status: 204 })],
    ["empty body", new Response("")],
    ["JSON null", Response.json(null)],
    ["empty object", Response.json({})],
    ["wrapped messages", Response.json({ messages: [message(1, daysAgo(0.5))] })],
    ["primitive", Response.json(false)],
  ] as const)("preserves the monitor cursor on %s", async (_, response) => {
    const { monitored, stateDir, last, emit, run } = await searchWindow("monitor");
    monitored.fetchFn.mockResolvedValueOnce(response);
    await expect(run()).rejects.toThrow("expected an array of messages");
    expect(emit).not.toHaveBeenCalled();
    expect(monitored.emitCheckpoint).not.toHaveBeenCalled();
    expect(__test__.readMonitorCursor(monitored)).toEqual(last);
    expect(receipts(stateDir)).toMatchObject([{
      result: "failed", total_emitted_count: 0, transactional_tail_continuity_proven: false,
    }]);
  });

  it.each([
    { id: "mail", send_time: "", create_time: campaignTime },
    { id: "mail", send_time: " ", create_time: campaignTime },
  ])("falls back to create_time when send_time is blank (%j)", async (row) => {
    const page = { campaigns: [row] };
    await expect(__test__.listAllCampaigns({ ...client, fetchFn: async () => Response.json(page) }, daysAgo(1)))
      .resolves.toEqual(page.campaigns);
  });

  it.each([
    { id: "private-marker" },
    { id: "mail", send_time: "", create_time: " " },
    { id: "mail", send_time: "private-marker", create_time: campaignTime },
    { id: "mail", create_time: "private-marker" },
  ])("rejects a single invalid campaign before merging or advancing the monitor (%j)", async (row) => {
    const { monitored, stateDir, last, emit, run } = await searchWindow("monitor");
    const page = { campaigns: [row] };
    const error = { message: "Mailchimp invalid campaign timestamp" };
    await expect(__test__.listAllCampaigns({ ...client, fetchFn: async () => Response.json(page) }, last))
      .rejects.toMatchObject(error);
    monitored.fetchFn.mockResolvedValueOnce(Response.json([message(1, daysAgo(0.5))]))
      .mockResolvedValueOnce(Response.json(page));
    await expect(run()).rejects.toMatchObject(error);
    expect(emit).not.toHaveBeenCalled();
    expect(monitored.emitCheckpoint).not.toHaveBeenCalled();
    expect(__test__.readMonitorCursor(monitored)).toEqual(last);
    const history = receipts(stateDir);
    expect(history).toMatchObject([{ result: "failed", total_emitted_count: 0 }]);
    expect(JSON.stringify(history)).not.toContain("private-marker");
  });

  const invalidMessage = "Mailchimp Transactional search returned an invalid message";

  it("rejects NaN before projecting a search record", () => {
    // NaN cannot be represented in a JSON response.
    expect(() => __test__.transactionalRecord(client, { ts: NaN })).toThrow(new Error(invalidMessage));
  });

  describe.each(["monitor", "backfill"] as const)("%s", (mode) => {
    it.each([
      ["null", '[null]'],
      ["null after a valid message", '[{"_id":"private-marker","ts":100},null]'],
      ["array", '[[]]'],
      ["string", '["bad"]'],
      ["number", '[42]'],
      ["empty object", '[{}]'],
      ["missing timestamp", '[{"_id":"private-marker"}]'],
      ["null timestamp", '[{"ts":null}]'],
      ["boolean timestamp", '[{"ts":true}]'],
      ["numeric string", '[{"ts":"100"}]'],
      ["infinite timestamp", '[{"ts":1e400}]'],
      ["out-of-range timestamp", '[{"ts":1e13}]'],
      ["invalid date", '[{"sent_at":"private-marker"}]'],
    ])("rejects the entire search on %s", async (_, body) => {
      const { monitored, stateDir, last, emit, run } = await searchWindow(mode);
      monitored.fetchFn.mockResolvedValueOnce(new Response(body));
      await expect(run()).rejects.toMatchObject({ message: invalidMessage });
      expect(emit).not.toHaveBeenCalled();
      expect(monitored.emitCheckpoint).not.toHaveBeenCalled();
      expect(__test__.readMonitorCursor(monitored)).toEqual(last);
      const history = receipts(stateDir);
      expect(history).toMatchObject([{
        mode, result: "failed", total_emitted_count: 0, transactional_emitted_count: 0,
        transactional_tail_continuity_proven: false,
      }]);
      expect(JSON.stringify(history)).not.toContain("private-marker");
    });

    it("accepts an empty search", async () => {
      const { monitored, stateDir, last, emit, run } = await searchWindow(mode);
      await run();
      expect(emit).not.toHaveBeenCalled();
      expect(monitored.emitCheckpoint).toHaveBeenCalledTimes(mode === "monitor" ? 1 : 0);
      const cursor = __test__.readMonitorCursor(monitored)!;
      if (mode === "monitor") expect(cursor.getTime()).toBeGreaterThan(last.getTime());
      else expect(cursor).toEqual(last);
      expect(receipts(stateDir)).toMatchObject([{
        mode, result: "succeeded", total_emitted_count: 0,
        transactional_tail_continuity_proven: true,
        ...(mode === "monitor" ? { window_through: cursor.toISOString() } : {}),
      }]);
    });

    it("deduplicates provider IDs and digest IDs with either timestamp format", async () => {
      const { monitored, stateDir, emit, run } = await searchWindow(mode);
      const native = message(1, daysAgo(0.75));
      const dated = { sent_at: daysAgo(0.5).toISOString() };
      const digest = createHash("sha256").update(JSON.stringify(dated)).digest("hex");
      monitored.fetchFn.mockResolvedValueOnce(Response.json([dated, native, native, dated]));
      await run();
      const records = emit.mock.calls.map(([record]) => record);
      expect(ids(records)).toEqual([
        "mailchimp:moon-mailchimp:transactional:msg-1",
        `mailchimp:moon-mailchimp:transactional:${digest}`,
      ]);
      expect(timestamps(records)).toEqual([native.ts * 1000, Date.parse(dated.sent_at)]);
      expect(receipts(stateDir)).toMatchObject([{
        mode, result: "succeeded", transactional_search_candidate_count: 4,
        transactional_emitted_count: 2, transactional_deduplicated_count: 2,
        transactional_tail_continuity_proven: true,
      }]);
    });
  });

  it("rejects a non-array search response during recent backfill", async () => {
    const stubbed = await stubbedClient({ campaigns: [], messages: [] });
    stubbed.client.fetchFn = vi.fn(stubbed.client.fetchFn).mockResolvedValueOnce(Response.json({}));
    await expect(backfill(stubbed, daysAgo(1), daysAgo(0.5))).rejects.toThrow("expected an array of messages");
    expect(receipts(stubbed.stateDir)).toMatchObject([{
      result: "failed", total_emitted_count: 0, transactional_tail_continuity_proven: false,
    }]);
  });
});

describe("bounded provider JSON", () => {
  const limit = 16 * 1024 * 1024;
  const overflowMessage = "Mailchimp JSON response exceeds 16 MiB";

  function boundaryResponse(json: unknown, status: number, length: string | undefined, overflow: boolean) {
    const prefix = strToU8(JSON.stringify(json));
    const chunks = [prefix, new Uint8Array(limit - prefix.byteLength).fill(0x20)];
    if (overflow) chunks.push(Uint8Array.of(0x20));
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      const chunk = chunks.shift();
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    });
    // Cancellation failures must never replace the local size error or trigger retries.
    const cancel = vi.fn(async () => { throw new Error("private cancellation details"); });
    const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
    const headers = new Headers({ "retry-after": "0" });
    if (length) headers.set("content-length", length);
    return { response: new Response(body, { status, headers }), pull, cancel };
  }

  describe.each([
    [200, undefined], [200, "1"], [500, undefined], [500, "1"],
  ] as const)("HTTP %i with Content-Length %s", (status, length) => {
    it("accepts exactly 16 MiB and applies the normal status rules", async () => {
      const page = { campaigns: [{ id: "🌙", send_time: campaignTime }] };
      const retry = { campaigns: [{ id: "retry", send_time: campaignTime }] };
      const { response, cancel } = boundaryResponse(page, status, length, false);
      const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(response)
        .mockResolvedValueOnce(Response.json(retry));
      await expect(__test__.listAllCampaigns({ ...client, fetchFn }, daysAgo(1)))
        .resolves.toEqual(status === 200 ? page.campaigns : retry.campaigns);
      expect(fetchFn).toHaveBeenCalledTimes(status === 200 ? 1 : 2);
      expect(cancel).not.toHaveBeenCalled();
      expect(response.body!.locked).toBe(false);
    });

    it("cancels at the first excess byte without a retry or provider details", async () => {
      const page = { campaigns: [{ id: "🌙", send_time: campaignTime }], detail: `private body ${client.marketingApiKey}` };
      const { response, pull, cancel } = boundaryResponse(page, status, length, true);
      const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(response)
        .mockResolvedValue(Response.json({ campaigns: [] }));
      await expect(__test__.listAllCampaigns({ ...client, fetchFn }, daysAgo(1)))
        .rejects.toMatchObject({ message: overflowMessage });
      expect(fetchFn).toHaveBeenCalledOnce();
      expect(pull).toHaveBeenCalledTimes(3);
      expect(cancel).toHaveBeenCalledOnce();
      expect(response.body!.locked).toBe(false);
    });
  });

  it("decodes split JSON and multibyte UTF-8 despite an inflated length hint", async () => {
    const page = { campaigns: [{ id: "café 🌙", send_time: campaignTime }] };
    const fetchFn = async () => new Response(new ReadableStream({
      start(controller) {
        for (const byte of strToU8(JSON.stringify(page))) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }), { headers: { "content-length": String(limit + 1) } });
    await expect(__test__.listAllCampaigns({ ...client, fetchFn }, daysAgo(1))).resolves.toEqual(page.campaigns);
  });

  it("accepts both a null 204 body and an empty stream", async () => {
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(""));
    await expect(__test__.health({ ...client, fetchFn })).resolves.toMatchObject({
      connected: true, details: { marketing: {}, transactional: {} },
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("never publishes a partial Transactional search or advances the monitor on overflow", async () => {
    const { client, stateDir } = await stubbedClient({ campaigns: [], messages: [] });
    const last = daysAgo(1);
    const row = message(1, daysAgo(0.5), { subject: `private ${client.transactionalApiKey}` });
    const { response, cancel } = boundaryResponse([row], 200, "1", true);
    const monitored = {
      ...client, fetchFn: vi.fn<typeof fetch>().mockResolvedValueOnce(response),
      checkpoints: { "monitor/transactional": { completed_through: last.toISOString() } },
      emitCheckpoint: vi.fn(),
    };
    const emit = vi.fn();
    await expect(__test__.monitor({ client: monitored, signal: new AbortController().signal }, emit))
      .rejects.toMatchObject({ message: overflowMessage });
    expect(monitored.fetchFn).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(emit).not.toHaveBeenCalled();
    expect(monitored.emitCheckpoint).not.toHaveBeenCalled();
    expect(__test__.readMonitorCursor(monitored)).toEqual(last);
    expect(receipts(stateDir)).toMatchObject([{ result: "failed", total_emitted_count: 0 }]);
  });
});

describe("provider deadlines and marketing progress", () => {
  it("keeps one deadline across network, rate limit and server retries", async () => {
    const fetchFn = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("connection reset"))
      .mockResolvedValueOnce(Response.json({}, { status: 429, headers: { "retry-after": "0" } }))
      .mockResolvedValueOnce(Response.json({}, { status: 503, headers: { "retry-after": "0" } }))
      .mockResolvedValueOnce(Response.json({ campaigns: [] }));
    await expect(__test__.listAllCampaigns({ ...client, fetchFn }, daysAgo(1))).resolves.toEqual([]);
    expect(fetchFn).toHaveBeenCalledTimes(4);
    const signal = fetchFn.mock.calls[0]![1]!.signal!;
    for (const [, init] of fetchFn.mock.calls) expect(init?.signal).toBe(signal);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });

  it.each(["headers", "body", "backoff"])("shares the configured deadline through %s", async (phase) => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    const cancel = vi.fn();
    try {
      const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        expect(init?.signal).toBe(controller.signal);
        if (phase === "headers") {
          return new Promise<never>((_, reject) => {
            init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
            controller.abort();
          });
        }
        if (phase === "body") {
          return new Response(new ReadableStream({
            pull() { controller.abort(); },
            cancel,
          }, { highWaterMark: 0 }));
        }
        setImmediate(() => controller.abort());
        return Response.json({}, { status: 429, headers: { "retry-after": "60" } });
      });
      const configured = { ...client, fetchFn, runtimeConfig: { request_timeout_ms: 37 } };
      await expect(__test__.listAllCampaigns(configured, daysAgo(1))).rejects.toMatchObject({ name: "AbortError" });
      expect(timeout).toHaveBeenCalledExactlyOnceWith(37);
      if (phase === "body") expect(cancel).toHaveBeenCalledOnce();
      expect(fetchFn).toHaveBeenCalledOnce();
    } finally {
      timeout.mockRestore();
    }
  });

  it.each([null, 42, true, "  \t "])("rejects unusable marketing identities %j before publishing the page", async (value) => {
    const paged = { ...client, fetchFn: async () => Response.json({
      campaigns: [{ id: "mail" }, { id: value }],
      emails: [{ email_id: "first" }, { email_id: value, email_address: value }],
    }) };
    await expect(__test__.listAllCampaigns(paged, daysAgo(1))).rejects.toThrow("missing campaign ID");
    const emit = vi.fn();
    await expect(__test__.emitCampaignActivity(paged, "mail", { remaining: 1 }, emit))
      .rejects.toThrow("missing recipient identity");
    expect(emit).not.toHaveBeenCalled();
  });

  it("uses trimmed IDs and falls back to the normalized address hash for recipients without an ID", async () => {
    const paged = { ...client, fetchFn: async () => Response.json({
      emails: [{ email_id: " first " }, { email_address: " Customer@Example.com " }],
    }) };
    const emitted: string[] = [];
    await __test__.emitCampaignActivity(paged, "mail", { remaining: 1 }, (activity) => {
      const record = __test__.marketingRecipientRecord(client, { id: " mail ", send_time: campaignTime }, activity);
      emitted.push(record.payload.external_record_id);
      expect(JSON.stringify(record)).not.toContain("Customer@Example.com");
    });
    const hash = createHash("sha256").update("customer@example.com").digest("hex");
    expect(emitted).toEqual([
      "mailchimp:moon-mailchimp:marketing:mail:first",
      `mailchimp:moon-mailchimp:marketing:mail:${hash}`,
    ]);
  });

  it.each([
    { path: "/campaigns", page: { campaigns: [{ id: "mail" }, {}] },
      error: "Mailchimp missing campaign ID", priorRecords: [] },
    { path: "/email-activity", page: { emails: [{ email_address: "private@example.com" }, {}] },
      error: "Mailchimp missing recipient identity", priorRecords: ["mailchimp:moon-mailchimp:marketing-campaign:mail"] },
  ])("fails the monitor without publishing any row from an unidentified $path page", async ({
    path, page, error, priorRecords,
  }) => {
    const { client, stateDir } = await stubbedClient({ campaigns: [campaign("mail", daysAgo(0.5), 2)], messages: [] });
    const last = daysAgo(1);
    const controller = new AbortController();
    const monitored = {
      ...client,
      fetchFn: async (url: URL | Request | string, init?: RequestInit) =>
        new URL(String(url)).pathname.endsWith(path) ? Response.json(page) : client.fetchFn(url, init),
      checkpoints: { "monitor/transactional": { completed_through: last.toISOString() } },
      emitCheckpoint: vi.fn(() => controller.abort()),
    };
    const emitted: string[] = [];
    await expect(__test__.monitor({ client: monitored, signal: controller.signal }, (record) => {
      emitted.push(record.payload.external_record_id);
    })).rejects.toMatchObject({ message: error });
    expect(emitted).toEqual(priorRecords);
    expect(monitored.emitCheckpoint).not.toHaveBeenCalled();
    expect(__test__.readMonitorCursor(monitored)).toEqual(last);
    expect(receipts(stateDir)).toMatchObject([{
      result: "failed", mode: "monitor", total_emitted_count: priorRecords.length, recipient_record_count: 0,
    }]);
  });

  it.each(["campaigns", "emails"])("rejects repeated full %s before duplicate emissions", async (field) => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ id: String(i), email_id: String(i) }));
    let calls = 0;
    const paged = { ...client, fetchFn: async () => {
      calls += 1;
      return Response.json({ [field]: calls === 1 ? rows : [...rows].reverse(), total_items: 3000 });
    } };
    const emit = vi.fn();
    const scan = field === "emails"
      ? __test__.emitCampaignActivity(paged, "id", { remaining: 3 }, emit)
      : __test__.listAllCampaigns(paged, daysAgo(1), undefined, { remaining: 3 });
    await expect(scan).rejects.toThrow("repeated marketing page");
    expect(calls).toBe(2);
    expect(emit).toHaveBeenCalledTimes(field === "emails" ? 1000 : 0);
  });

  it.each([1000, 1001])("keeps all %i rows without reading past the reported total", async (total) => {
    const rows = Array.from({ length: total }, (_, i) => ({ email_id: String(i) }));
    let calls = 0;
    const paged = { ...client, fetchFn: async () => {
      const offset = calls++ * 1000;
      return Response.json({ emails: rows.slice(offset, offset + 1000), total_items: total });
    } };
    const emit = vi.fn();
    await __test__.emitCampaignActivity(paged, "id", { remaining: 2 }, emit);
    expect(emit).toHaveBeenCalledTimes(total);
    expect(calls).toBe(Math.ceil(total / 1000));
  });

  it("leaves the last completed checkpoint intact when an activity window hits the shared limit", async () => {
    const stubbed = await stubbedClient({
      campaigns: [campaign("mail", daysAgo(0.5), 1001)], messages: [],
    }, { max_marketing_pages: 2 });
    const last = daysAgo(1);
    const emitCheckpoint = vi.fn();
    const monitored = {
      ...stubbed.client, emitCheckpoint,
      checkpoints: { "monitor/transactional": { completed_through: last.toISOString() } },
    };
    const ctx = { client: monitored, signal: new AbortController().signal };
    await expect(__test__.monitor(ctx, () => {})).rejects.toThrow("page limit exceeded");
    expect(emitCheckpoint).not.toHaveBeenCalled();
    expect(__test__.readMonitorCursor(monitored)).toEqual(last);
    expect(receipts(stubbed.stateDir)).toMatchObject([{ result: "failed", recipient_record_count: 1000 }]);
  });

  it("detaches monitor listeners on wake, cancellation and pre-abort", async () => {
    const controller = new AbortController();
    const { signal } = controller;
    await __test__.waitForMonitor(signal, 1);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    const pending = __test__.waitForMonitor(signal);
    controller.abort();
    await pending;
    await __test__.waitForMonitor(signal);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });
});
