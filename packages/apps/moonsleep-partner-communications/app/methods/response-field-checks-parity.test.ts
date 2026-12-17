import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { test } from "vitest";
import { getCurrentReview, inspectAlibabaConversation } from "./index.ts";
import { listProposalBatches, parseProposalRequest } from "./proposal-store.ts";
import { listReviewWorkspaces, parseReviewRequest } from "./review-store.ts";

function context(response: unknown, params: Record<string, unknown> = {}) {
  return { params, nex: { records: { list: async () => response } } } as unknown as
    Parameters<typeof listProposalBatches>[0];
}

const connection = "é".repeat(64); // 128 UTF-8 bytes
const record = {
  id: "record:1", platform: "alibaba", thread_id: "thread", timestamp: 1_785_000_000_000,
  metadata: { family: "message", source_connection_id: connection },
  payload: {
    provider_object_json: "{}",
    provider_object_sha256: "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
  },
};

async function inspect(response: unknown, connection_id = connection) {
  return await inspectAlibabaConversation(context(response, { connection_id, provider_thread_id: "thread" }));
}

test("a populated payload wins and an empty payload retains the outer records", async () => {
  const page = { records: [record] };
  for (const response of [{ payload: page, records: null }, { ...page, payload: {} }]) {
    const result = await inspect(response) as Record<string, unknown>;
    assert.equal(result.connection_id, connection);
    assert.equal(result.record_count, 1);
    assert.equal(result.record_id_set_sha256, "f2afd9d0ecb1982be54a49c33c63ef9cb162de6c7871f8cad3988d6538264ace");
    assert.deepEqual((await listProposalBatches(context(response))).batches, []);
    assert.deepEqual((await listReviewWorkspaces(context(response))).workspaces, []);
  }
  await assert.rejects(inspect(page, connection + "x"), { message: "connection_id is invalid" });
});

test("all three readers reject failed responses before using any nested records", async () => {
  for (const [error, message] of [
    [{ message: "  denied  " }, "denied"],
    [{ message: "   " }, "Nex operation failed"],
    [undefined, "Nex operation failed"],
  ] as const) {
    const response = { ok: false, error, payload: { records: [record] } };
    await assert.rejects(inspect(response), { message });
    await assert.rejects(listProposalBatches(context(response)), { message });
    await assert.rejects(listReviewWorkspaces(context(response)), { message });
  }
});

test("required workspace keys reject non-strings, blanks and surrounding whitespace", async () => {
  for (const workspace_key of [42, null, undefined, {}, [], "", " \t ", " key", "key "]) {
    const error = { message: "workspace_key is invalid" };
    assert.throws(() => parseProposalRequest({ workspace_key, partner_category: "vendor" }), error);
    assert.throws(() => parseReviewRequest({ workspace_key }), error);
    await assert.rejects(async () => getCurrentReview(context({ records: [] }, { workspace_key })), error);
  }
});

test("both stores preserve notes at 2,048 UTF-8 bytes and reject one extra byte", () => {
  const common = { workspace_key: "partner", record_ids: [record.id] };
  const proposal = (proposal_note: string) => parseProposalRequest({
    ...common, proposal_note, proposed_canonical_entity_id: "vendor", partner_category: "vendor",
    classifier_id: "classifier", classifier_prompt_sha256: "a".repeat(64),
    open_loop_proposals: [], source_coverage_proposals: [],
  });
  const review = (review_note: string) => parseReviewRequest({
    ...common, review_note, canonical_entity_id: "vendor", identity_resolutions: [],
    workspace_assertions: [], open_loop_assertions: [], source_coverage_assertions: [],
  });
  const note = "🌙".repeat(512);
  assert.equal(proposal(note).proposal_note, note);
  assert.equal(review(note).review_note, note);
  assert.throws(() => proposal(note + "x"), { message: "proposal_note is invalid" });
  assert.throws(() => review(note + "x"), { message: "review_note is invalid" });
});

test("local runtime imports from the methods entry point are acyclic", () => {
  const checked = new Set<string>();
  function visit(file: URL, chain: string[]) {
    assert.ok(!chain.includes(file.pathname), `import cycle: ${[...chain, file.pathname].join(" -> ")}`);
    if (checked.has(file.pathname)) return;
    // Drop type-only imports before following the emitted module specifiers.
    const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext },
    });
    for (const { fileName } of ts.preProcessFile(outputText, true, true).importedFiles) {
      if (fileName.startsWith(".")) {
        visit(new URL(fileName.replace(/\.js$/, ".ts"), file), [...chain, file.pathname]);
      }
    }
    checked.add(file.pathname);
  }
  visit(new URL("./index.ts", import.meta.url), []);
});
