import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { initializeDatabase } from "../../../../../nex/src/storage/migrations/initialize.ts";
import {
  runPartnerBoundedHistoricalShadowV2,
  type PartnerShadowIdentityReceiptRow,
  type PartnerShadowV2Receipt,
  type PartnerShadowV2Request,
} from "./bounded-historical-shadow-v2.ts";
import type { PartnerShadowRevisionRow } from "./bounded-historical-shadow.ts";
import {
  parseObject as object,
  exactText as text,
  shadowMemoryLocation,
  resolveFreshReceiptPath as freshReceiptPath,
  writeSealedReceipt as writeReceipt,
  buildReadOnlyRevisionQuery,
  shadowPgClient,
  readShadowSnapshot,
  decodeShadowRevision,
} from "./bounded-shadow-execution-adapter.ts";

const MAX_MEMBERS = 5;
const SAFE_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;
const SAFE_REF = /^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,255}$/;

export type PartnerShadowV2AdapterInput = {
  request: PartnerShadowV2Request;
};

export type PartnerShadowV2PgResult = {
  rows: Array<Record<string, unknown>>;
};

export type PartnerShadowV2PgClient = {
  connect(): Promise<void>;
  query(
    text: string,
    values?: unknown[],
  ): Promise<PartnerShadowV2PgResult>;
  end(): Promise<void>;
};

export type PartnerShadowV2PgFactory = (
  dsn: string,
  runtimeModuleRoot: string,
) => PartnerShadowV2PgClient | Promise<PartnerShadowV2PgClient>;

export type PartnerShadowV2AdapterOptions = {
  requestPath: string;
  postgresUrlFile: string;
  postgresSchema: string;
  canonicalManifestPath: string;
  shadowMemoryPath: string;
  receiptPath: string;
  expectedOwnerUid: number;
  runtimeModuleRoot: string;
  resume: boolean;
  pgClientFactory?: PartnerShadowV2PgFactory;
};

function safeRef(value: unknown, field: string): string {
  const parsed = text(value, field);
  if (!SAFE_REF.test(parsed) || parsed.includes("@")) {
    throw new Error(`${field} must be a safe opaque reference`);
  }
  return parsed;
}

function exactInputFile(
  path: string,
  expectedMode: number,
  expectedUid: number,
): void {
  const entry = lstatSync(path);
  if (!entry.isFile() || entry.isSymbolicLink()) {
    throw new Error(`${path} must be a regular non-symlink file`);
  }
  if (entry.uid !== expectedUid || (entry.mode & 0o777) !== expectedMode) {
    throw new Error(
      `${path} must have exact owner uid ${expectedUid} and mode ${expectedMode.toString(8)}`,
    );
  }
}

export function resolveV2ShadowMemoryPath(
  path: string,
  expectedUid: number,
  resume: boolean,
): string {
  const resolved = shadowMemoryLocation(path, expectedUid);
  if (!resume && existsSync(resolved)) {
    throw new Error("new isolated shadow memory path must not already exist");
  }
  if (resume) {
    if (!existsSync(resolved)) {
      throw new Error("resume requires an existing isolated shadow memory file");
    }
    exactInputFile(resolved, 0o600, expectedUid);
  }
  return resolved;
}

function safeSchema(postgresSchema: string): string {
  if (!SAFE_IDENTIFIER.test(postgresSchema)) {
    throw new Error("postgres schema is invalid");
  }
  return `"${postgresSchema}"`;
}

export function buildV2RevisionQuery(postgresSchema: string): string {
  return buildReadOnlyRevisionQuery(postgresSchema);
}

export function buildV2IdentityQuery(postgresSchema: string): string {
  const schema = safeSchema(postgresSchema);
  return [
    "SELECT json_build_object(",
    "  'id', r.id,",
    "  'source_revision_id', r.source_revision_id,",
    "  'connection_id', r.connection_id,",
    "  'identity_contract_version', r.identity_contract_version,",
    "  'identity_result_digest', r.identity_result_digest,",
    "  'status', r.status,",
    "  'parties', COALESCE(json_agg(json_build_object(",
    "    'party_ordinal', p.party_ordinal,",
    "    'contact_observation_id', p.contact_observation_id,",
    "    'observed_entity_id', p.observed_entity_id,",
    "    'canonical_entity_id_at_commit', p.canonical_entity_id_at_commit",
    "  ) ORDER BY p.party_ordinal) FILTER (WHERE",
    "    p.receipt_id IS NOT NULL",
    "    AND p.contact_observation_id IS NOT NULL",
    "    AND p.observed_entity_id IS NOT NULL",
    "    AND p.canonical_entity_id_at_commit IS NOT NULL",
    "  ), '[]'::json)",
    ") AS identity_receipt",
    `FROM ${schema}."ingress_identity_receipts" r`,
    `LEFT JOIN ${schema}."ingress_identity_parties" p ON p.receipt_id = r.id`,
    "WHERE r.id = ANY($1::text[])",
    "GROUP BY r.id, r.source_revision_id, r.connection_id,",
    "         r.identity_contract_version, r.identity_result_digest, r.status",
    "ORDER BY r.id;",
    "",
  ].join("\n");
}

function parseIdentityReceipt(
  value: unknown,
  index: number,
): PartnerShadowIdentityReceiptRow {
  const row = object(value, `postgres identity receipt ${index}`);
  if (!Array.isArray(row.parties) || row.parties.length > 32) {
    throw new Error(`postgres identity receipt ${index}.parties is invalid`);
  }
  return {
    id: safeRef(row.id, `postgres identity receipt ${index}.id`),
    source_revision_id: safeRef(
      row.source_revision_id,
      `postgres identity receipt ${index}.source_revision_id`,
    ),
    connection_id: safeRef(
      row.connection_id,
      `postgres identity receipt ${index}.connection_id`,
    ),
    identity_contract_version: safeRef(
      row.identity_contract_version,
      `postgres identity receipt ${index}.identity_contract_version`,
    ),
    identity_result_digest:
      typeof row.identity_result_digest === "string"
        ? row.identity_result_digest
        : "",
    status: text(row.status, `postgres identity receipt ${index}.status`),
    parties: row.parties.map((entry, partyIndex) => {
      const party = object(
        entry,
        `postgres identity receipt ${index}.parties[${partyIndex}]`,
      );
      const ordinal = Number(party.party_ordinal);
      if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal > 31) {
        throw new Error(
          `postgres identity receipt ${index}.parties[${partyIndex}].party_ordinal is invalid`,
        );
      }
      return {
        party_ordinal: ordinal,
        contact_observation_id: safeRef(
          party.contact_observation_id,
          `postgres identity receipt ${index}.parties[${partyIndex}].contact_observation_id`,
        ),
        observed_entity_id: safeRef(
          party.observed_entity_id,
          `postgres identity receipt ${index}.parties[${partyIndex}].observed_entity_id`,
        ),
        canonical_entity_id_at_commit: safeRef(
          party.canonical_entity_id_at_commit,
          `postgres identity receipt ${index}.parties[${partyIndex}].canonical_entity_id_at_commit`,
        ),
      };
    }),
  };
}

async function readV2Snapshot(input: {
  dsn: string;
  postgresSchema: string;
  revisionIds: string[];
  identityReceiptIds: string[];
  runtimeModuleRoot: string;
  pgClientFactory: PartnerShadowV2PgFactory;
}): Promise<{
  revisions: PartnerShadowRevisionRow[];
  identityReceipts: PartnerShadowIdentityReceiptRow[];
}> {
  if (
    input.revisionIds.length < 1 ||
    input.revisionIds.length > MAX_MEMBERS ||
    new Set(input.revisionIds).size !== input.revisionIds.length ||
    input.identityReceiptIds.length !== input.revisionIds.length ||
    new Set(input.identityReceiptIds).size !== input.identityReceiptIds.length
  ) {
    throw new Error("snapshot inventory must contain 1-5 unique exact bindings");
  }
  const revisionIds = input.revisionIds.map((value, index) =>
    safeRef(value, `revision_ids[${index}]`),
  );
  const identityReceiptIds = input.identityReceiptIds.map((value, index) =>
    safeRef(value, `identity_receipt_ids[${index}]`),
  );
  const client = await input.pgClientFactory(
    input.dsn,
    input.runtimeModuleRoot,
  );
  const [revisionResult, identityResult] = await readShadowSnapshot(
    client,
    "read-only PostgreSQL Partner snapshot failed",
    async (db) => [
      await db.query(buildV2RevisionQuery(input.postgresSchema), [revisionIds]),
      await db.query(buildV2IdentityQuery(input.postgresSchema), [identityReceiptIds]),
    ],
  );
  if (!revisionResult || !identityResult) {
    throw new Error("read-only PostgreSQL Partner snapshot is incomplete");
  }
  const revisions = revisionResult.rows.map((row, index) =>
    decodeShadowRevision(row.revision, index, safeRef),
  );
  if (
    revisions.length !== revisionIds.length ||
    new Set(revisions.map((row) => row.id)).size !== revisions.length
  ) {
    throw new Error("PostgreSQL snapshot does not exactly cover source revisions");
  }
  const identityReceipts = identityResult.rows.map((row, index) =>
    parseIdentityReceipt(row.identity_receipt, index),
  );
  if (
    new Set(identityReceipts.map((row) => row.id)).size !==
    identityReceipts.length
  ) {
    throw new Error("PostgreSQL snapshot contains duplicate identity receipts");
  }
  return { revisions, identityReceipts };
}

function parseRequest(path: string): PartnerShadowV2AdapterInput {
  const parsed = object(JSON.parse(readFileSync(path, "utf8")), "adapter request");
  const request = object(parsed.request, "adapter request.request");
  if (
    !Array.isArray(request.members) ||
    request.members.length < 1 ||
    request.members.length > MAX_MEMBERS
  ) {
    throw new Error("adapter request must contain 1-5 members");
  }
  return { request: request as PartnerShadowV2Request };
}

export async function executePartnerShadowV2Adapter(
  options: PartnerShadowV2AdapterOptions,
): Promise<PartnerShadowV2Receipt> {
  exactInputFile(options.requestPath, 0o600, options.expectedOwnerUid);
  exactInputFile(options.postgresUrlFile, 0o400, options.expectedOwnerUid);
  exactInputFile(
    options.canonicalManifestPath,
    0o400,
    options.expectedOwnerUid,
  );
  const shadowMemoryPath = resolveV2ShadowMemoryPath(
    options.shadowMemoryPath,
    options.expectedOwnerUid,
    options.resume,
  );
  const receiptPath = freshReceiptPath(
    options.receiptPath,
    options.expectedOwnerUid,
  );
  const adapterInput = parseRequest(options.requestPath);
  const dsn = text(
    readFileSync(options.postgresUrlFile, "utf8").trim(),
    "PostgreSQL URL",
  );
  const snapshot = await readV2Snapshot({
    dsn,
    postgresSchema: options.postgresSchema,
    revisionIds: adapterInput.request.members.map((member) => member.revision_id),
    identityReceiptIds: adapterInput.request.members.map(
      (member) => member.identity_receipt_id,
    ),
    runtimeModuleRoot: options.runtimeModuleRoot,
    pgClientFactory: options.pgClientFactory ?? ((url, root) =>
      shadowPgClient(url, root, "moonsleep-partner-pd11-shadow-v2")),
  });
  const revisions = new Map(snapshot.revisions.map((row) => [row.id, row]));
  const identities = new Map(
    snapshot.identityReceipts.map((row) => [row.id, row]),
  );
  const db = new DatabaseSync(shadowMemoryPath);
  try {
    chmodSync(shadowMemoryPath, 0o600);
    db.exec("PRAGMA foreign_keys = ON");
    initializeDatabase("memory", db);
    const receipt = await runPartnerBoundedHistoricalShadowV2({
      store: {
        async getRecordRevision(id) {
          return revisions.get(id) ?? null;
        },
        async getIdentityReceipt(id) {
          return identities.get(id) ?? null;
        },
      },
      shadowMemoryDb: db,
      request: adapterInput.request,
      canonicalManifestPath: options.canonicalManifestPath,
    });
    db.close();
    writeReceipt(receiptPath, receipt);
    return receipt;
  } catch (error) {
    db.close();
    throw error;
  }
}
