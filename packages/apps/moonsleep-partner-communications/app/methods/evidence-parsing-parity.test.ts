import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { canonicalize, commitProposalBatch, parseProposalRequest } from "./proposal-store.ts";
import { commitReview, parseReviewRequest } from "./review-store.ts";
import { projectPartnerWorkspace } from "../src/projection.ts";

const record = {
  source_record_id: "record:1", source_revision_sha256: "a".repeat(64),
  provider: "gmail", connection_id: "mail", provider_thread_id: "thread", provider_message_id: "message",
  observed_at: "2026-12-01T00:00:00.000Z", direction: "inbound" as const, summary: "Café", attachment_count: 0,
};
const common = { workspace_key: "partner", record_ids: [record.source_record_id] };
const coverage = { source_record_id: record.source_record_id, disposition: "informational", open_loop_ids: [] };
const proposal = {
  ...common, proposed_canonical_entity_id: "vendor", partner_category: "vendor",
  classifier_id: "classifier", classifier_prompt_sha256: "b".repeat(64), proposal_note: "Café",
  open_loop_proposals: [], source_coverage_proposals: [{ ...coverage, assertion_origin: "model" }],
};
const review = {
  ...common, canonical_entity_id: "vendor", review_note: "Café",
  identity_resolutions: [{ source_record_id: record.source_record_id, status: "confirmed",
    decision_origin: "operator_review", canonical_entity_id: "vendor" }],
  workspace_assertions: [{ source_record_id: record.source_record_id, status: "confirmed",
    category: "vendor", assertion_origin: "operator_review" }],
  open_loop_assertions: [], source_coverage_assertions: [{ ...coverage, assertion_origin: "operator_review" }],
};

for (const [name, parse, body] of [
  ["proposal", parseProposalRequest, proposal],
  ["review", parseReviewRequest, review],
] as const) {
  test(`${name} preserves 1–50 exact, unique record IDs`, () => {
    const ids = Array.from({ length: 50 }, (_, i) => `record:${50 - i}`);
    const read = (record_ids: unknown) => parse({ ...body, record_ids }).record_ids;
    assert.deepEqual(read(["a"]), ["a"]);
    assert.deepEqual(read([...ids]), ids);
    for (const invalid of [null, "a", [], [...ids, "extra"]]) {
      assert.throws(() => read(invalid), /between 1 and 50/);
    }
    assert.throws(() => read(["a", "a"]), /must be unique/);
    for (const invalid of ["", " ", " a", "a ", "a b", 1, null, false]) {
      assert.throws(() => read(["valid", invalid]), /record_ids\[1\]/);
    }
  });
}

test("canonical bytes sort nested keys but retain array order", () => {
  const encode = (value: unknown) => JSON.stringify(canonicalize(value));
  const expected = '{"a":[{"a":1,"z":2},3],"b":0}';
  assert.equal(encode({ b: 0, a: [{ z: 2, a: 1 }, 3] }), expected);
  assert.equal(encode({ a: [{ a: 1, z: 2 }, 3], b: 0 }), expected);
  assert.notEqual(encode({ a: [3, { a: 1, z: 2 }], b: 0 }), expected);
});

function history(userId: string) {
  const records: Array<{ payload: Record<string, unknown> }> = [];
  const ctx = {
    user: { userId, email: `${userId}@Example.com` }, app: { config: {} },
    nex: {
      records: { list: async () => ({ records }) },
      record: {
        ingest: async ({ routing, payload }: { routing: object; payload: typeof records[number] }) => {
          records.push({ ...routing, ...payload });
          return { status: "completed" };
        },
      },
    },
  };
  return { ctx: ctx as unknown as Parameters<typeof commitReview>[0]["ctx"], records, user: ctx.user };
}

test("proposal and review retain their own authenticated actors and exact digest envelopes", async () => {
  const proposer = history("proposer");
  const reviewer = history("reviewer");
  const request = parseReviewRequest(review);
  const batch = {
    ctx: proposer.ctx, request: parseProposalRequest(proposal),
    records: [record], proposalIdempotencyKey: "proposal-key-0001",
  };
  const revision = {
    ctx: reviewer.ctx, request, previousRevisionSha256: null, reviewIdempotencyKey: "review-key-00001",
    projection: projectPartnerWorkspace({ records: [record], ...request }),
  };
  await assert.rejects(commitProposalBatch({ ...batch, ctx: history("").ctx }), /authenticated proposer/);
  await assert.rejects(commitReview({ ...revision, ctx: history("").ctx }), /authenticated reviewer/);

  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-12-02T00:00:00.000Z"));
    await commitProposalBatch(batch);
    await commitReview(revision);
  } finally {
    vi.useRealTimers();
  }
  const p = proposer.records[0].payload;
  const r = reviewer.records[0].payload;
  assert.equal(p.proposed_by_user_id, "proposer");
  assert.equal(r.reviewed_by_user_id, "reviewer");
  // Captured from the separate stores at 61971a38b48a.
  assert.equal(p.request_body_sha256, "594a7953a7ae821182f402dc5f4cb6519733ef29af95ca09bd3dc4bf1a916de8");
  assert.equal(p.proposal_response_sha256, "9d1fe6d5ab400245660002d5967fddb30196bdfdb2289ba689797a1b86d568b8");
  assert.equal(p.proposal_batch_sha256, "1a04c09fc4d8ed397ddc09c0afeea4115a11d6cc142b2129fc2df009ffe04dff");
  assert.equal(r.request_body_sha256, "95d1af2faf3e036fe6d7ac16500e7fd2e4035afbb4e27b489dbb68c64499b43d");
  assert.equal(r.revision_sha256, "0446fce164ca5e9e3f804b3694635e21c7c4f071ce9495850236b52ad39075b5");

  reviewer.user.userId = "proposer";
  await assert.rejects(commitReview(revision), /idempotency key was already used/);
  assert.equal(reviewer.records.length, 1);
});

test("the proposal store can load without importing the review store", async () => {
  vi.resetModules();
  vi.doMock("./review-store.ts", () => { throw new Error("reverse dependency on review-store"); });
  try {
    await import("./proposal-store.ts");
  } finally {
    vi.doUnmock("./review-store.ts");
    vi.resetModules();
  }
});
