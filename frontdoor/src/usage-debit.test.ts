import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import { FrontdoorStore } from "./frontdoor-store.js";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "frontdoor-usage-"));
  const file = join(dir, "store.db");
  const handles: Array<FrontdoorStore | DatabaseSync> = [];
  onTestFinished(() => {
    vi.restoreAllMocks();
    for (const handle of handles) handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function openStore() {
    const store = new FrontdoorStore(file);
    handles.push(store);
    return store;
  }
  const store = openStore();
  const db = new DatabaseSync(file);
  handles.push(db);
  store.upsertUser({ userId: "owner", entityId: "owner", disabled: false });
  const { accountId } = store.createAccount("First", "owner");
  const usage = {
    accountId, type: "usage" as const, amountCents: 25, description: "Hourly usage: 1 server(s)",
    referenceId: `billing-${accountId}-2026-12-30T09`,
  };
  const deposit = { accountId, type: "deposit" as const, amountCents: 100, description: "Top up" };
  store.addCredits(deposit);
  return { store, openStore, db, accountId, usage, deposit };
}

it("replays the original debit across handles beyond the five most recent transactions", () => {
  const { store, openStore, accountId, usage, deposit } = fixture();
  const other = openStore();
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => ++now);

  const first = store.deductCredits(usage);
  expect(first).toEqual({ ok: true, transactionId: expect.any(String), balanceAfterCents: 75 });
  for (let i = 0; i < 6; i++) store.addCredits(deposit);
  expect(store.deductCredits({ ...usage, amountCents: 675, referenceId: undefined }))
    .toMatchObject({ ok: true, balanceAfterCents: 0 });
  const history = other.getCreditTransactions(accountId);
  expect(other.getCreditTransactions(accountId, { limit: 5 }).some(t => t.referenceId === usage.referenceId))
    .toBe(false);

  expect(other.deductCredits(usage)).toEqual(first);
  expect(other.deductCredits({ ...usage, amountCents: 75, description: "Hourly usage: 3 server(s)" }))
    .toEqual(first);
  expect(store.getCreditBalance(accountId)?.balanceCents).toBe(0);
  expect(store.getCreditTransactions(accountId)).toEqual(history);
});

it("scopes usage to the account and hour and ignores deposit references", () => {
  const { store, accountId, usage, deposit } = fixture();
  const second = store.createAccount("Second", "owner").accountId;
  store.addCredits({ ...deposit, accountId: second, referenceId: usage.referenceId });
  expect(store.deductCredits(usage)).toMatchObject({ ok: true, balanceAfterCents: 75 });
  expect(store.deductCredits({ ...usage, accountId: second })).toMatchObject({ ok: true, balanceAfterCents: 75 });
  expect(store.deductCredits({ ...usage, referenceId: `billing-${accountId}-2026-12-30T10` }))
    .toMatchObject({ ok: true, balanceAfterCents: 50 });
});

it.each([undefined, "", "  "])("charges each call with reference %j", (referenceId) => {
  const { store, usage } = fixture();
  const debit = { ...usage, referenceId };
  expect(store.deductCredits(debit)).toMatchObject({ ok: true, balanceAfterCents: 75 });
  expect(store.deductCredits(debit)).toMatchObject({ ok: true, balanceAfterCents: 50 });
});

it("rolls back the balance and log on insert failure and allows a retry", () => {
  const { store, db, accountId, usage } = fixture();
  const history = store.getCreditTransactions(accountId);
  db.exec(`
    CREATE TRIGGER reject_usage BEFORE INSERT ON frontdoor_credit_transactions
    WHEN NEW.type = 'usage' BEGIN SELECT RAISE(ABORT, 'usage insert failed'); END;
  `);
  expect(() => store.deductCredits(usage)).toThrow("usage insert failed");
  expect(store.getCreditBalance(accountId)?.balanceCents).toBe(100);
  expect(store.getCreditTransactions(accountId)).toEqual(history);
  db.exec("DROP TRIGGER reject_usage");
  expect(store.deductCredits(usage)).toMatchObject({ ok: true, balanceAfterCents: 75 });
});

it("opens a legacy database with duplicate usage rows and replays the first without rewriting either", () => {
  const { store, openStore, db, accountId, usage } = fixture();
  db.exec("DROP INDEX idx_frontdoor_usage_reference");
  const first = store.deductCredits({ ...usage, referenceId: undefined });
  store.deductCredits({ ...usage, referenceId: undefined });
  db.prepare("UPDATE frontdoor_credit_transactions SET reference_id = ?, created_at_ms = 1 WHERE type = 'usage'")
    .run(usage.referenceId);
  const history = store.getCreditTransactions(accountId);
  expect(history.filter(t => t.referenceId === usage.referenceId)).toHaveLength(2);

  const reopened = openStore();
  expect(reopened.deductCredits(usage)).toEqual(first);
  expect(reopened.getCreditBalance(accountId)?.balanceCents).toBe(50);
  expect(reopened.getCreditTransactions(accountId)).toEqual(history);
});
