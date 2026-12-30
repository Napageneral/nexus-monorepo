import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { FrontdoorConfig, Principal, TenantConfig } from "./types.js";
import type { OidcClaims } from "./oidc-auth.js";
import {
  AutoProvisionStore,
  type OidcAccountRecord,
  type ProvisionRequestRecord,
  type TenantRecord,
} from "./autoprovision-store.js";

type ProvisionCommandResult = {
  tenant_id?: string;
  runtime_url?: string;
  runtime_public_base_url?: string;
  runtime_ws_url?: string;
  runtime_sse_url?: string;
  runtime_auth_token?: string;
  state_dir?: string;
  configured_apps?: string[];
};

type ValidatedProvisionCommandResult = {
  tenantId?: string;
  runtimeUrl: string;
  runtimePublicBaseUrl: string;
  runtimeWsUrl?: string;
  runtimeSseUrl?: string;
  runtimeAuthToken?: string;
  stateDir?: string;
  configuredApps: string[];
};

function normalizeText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeProductId(value: unknown): string {
  return normalizeText(value).toLowerCase();
}

function toSlug(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/g, "")
    .replace(/-+$/g, "");
  return normalized || "customer";
}

function parseRequiredURL(
  fieldName: string,
  value: unknown,
  protocols: ReadonlySet<string>,
): string {
  const raw = parseOptionalURL(fieldName, value, protocols);
  if (!raw) {
    throw new Error(`autoprovision_${fieldName}_missing`);
  }
  return raw;
}

function parseOptionalURL(
  fieldName: string,
  value: unknown,
  protocols: ReadonlySet<string>,
): string | undefined {
  const raw = normalizeText(value);
  if (!raw) {
    return undefined;
  }
  try {
    const parsed = new URL(raw);
    const protocol = parsed.protocol.toLowerCase();
    if (!protocols.has(protocol)) {
      throw new Error(`autoprovision_${fieldName}_invalid_scheme`);
    }
    return parsed.toString();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("autoprovision_")) {
      throw error;
    }
    throw new Error(`autoprovision_${fieldName}_invalid`);
  }
}

const httpProtocols = new Set(["http:", "https:"]);
const socketProtocols = new Set(["ws:", "wss:"]);

function validateProvisionCommandResult(
  result: ProvisionCommandResult,
): ValidatedProvisionCommandResult {
  const runtimeUrl = parseRequiredURL("runtime_url", result.runtime_url, httpProtocols);
  const runtimePublicBaseUrl = parseRequiredURL(
    "runtime_public_base_url",
    result.runtime_public_base_url,
    httpProtocols,
  );
  const runtimeWsUrl = parseOptionalURL("runtime_ws_url", result.runtime_ws_url, socketProtocols);
  const runtimeSseUrl = parseOptionalURL("runtime_sse_url", result.runtime_sse_url, httpProtocols);
  const configuredApps = Array.isArray(result.configured_apps)
    ? result.configured_apps.filter((a): a is string => typeof a === "string" && a.trim().length > 0).map((a) => a.trim().toLowerCase())
    : [];
  return {
    tenantId: normalizeText(result.tenant_id) || undefined,
    runtimeUrl,
    runtimePublicBaseUrl,
    runtimeWsUrl,
    runtimeSseUrl,
    runtimeAuthToken: normalizeText(result.runtime_auth_token) || undefined,
    stateDir: normalizeText(result.state_dir) || undefined,
    configuredApps,
  };
}

const maxProvisionStdoutBytes = 1024 * 1024;

async function runProvisionCommand(params: {
  command: string;
  payload: unknown;
  timeoutMs: number;
}): Promise<ProvisionCommandResult> {
  const command = params.command.trim();
  if (!command) {
    throw new Error("autoprovision_command_missing");
  }
  const payloadText = `${JSON.stringify(params.payload)}\n`;
  const timeoutMs = Number.isFinite(params.timeoutMs)
    ? Math.min(2_147_483_647, Math.max(1_000, Math.floor(params.timeoutMs)))
    : 120_000;
  const group = process.platform !== "win32";
  const child = spawn("bash", ["-lc", command], { detached: group });
  // A shell can exit before its children release the pipes. Keep one deadline
  // through close so it covers the whole isolated process group.
  let stopError: Error | undefined;
  function stop(reason: "timeout" | "stdout_overflow"): void {
    if (stopError) return;
    stopError = new Error(`autoprovision_command_${reason}`);
    try {
      if (group && child.pid) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {
      // The process group may have exited while its pipes were draining.
      child.kill("SIGKILL");
    }
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }

  const stdoutChunks: Buffer[] = [];
  let stdoutBytes = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    if (stopError) return;
    if (stdoutBytes + chunk.length > maxProvisionStdoutBytes) {
      stop("stdout_overflow");
      return;
    }
    stdoutBytes += chunk.length;
    stdoutChunks.push(chunk);
  });
  let hasStderr = false;
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    hasStderr ||= Boolean(normalizeText(chunk));
  });

  let inputFailed = false;
  child.stdin.on("error", () => {
    inputFailed = true;
  });

  const timeout = setTimeout(() => stop("timeout"), timeoutMs);
  const closed = once(child, "close");
  child.stdin.end(payloadText);
  const [code, signal] = await closed.finally(() => clearTimeout(timeout));
  if (stopError) throw stopError;
  const stdout = Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8");
  if (code !== 0) {
    const exitMarker = signal
      ? `signal_${signal}`
      : `exit_code_${String(code ?? "unknown")}`;
    const stdoutState = normalizeText(stdout) ? "stdout_present" : "stdout_empty";
    const stderrState = hasStderr ? "stderr_present" : "stderr_empty";
    throw new Error(`autoprovision_command_failed:${exitMarker}:${stdoutState}:${stderrState}`);
  }
  if (inputFailed) {
    throw new Error("autoprovision_command_input_failed");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("autoprovision_command_invalid_json");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("autoprovision_command_invalid_payload");
  }
  return parsed as ProvisionCommandResult;
}

function principalFromAccount(
  account: OidcAccountRecord,
  claims: OidcClaims,
  tenantIdOverride?: string,
): Principal {
  return {
    userId: account.userId,
    tenantId: tenantIdOverride ?? account.tenantId,
    entityId: account.entityId,
    displayName: account.displayName ?? claims.name,
    email: account.email ?? claims.email,
    roles: [...account.roles],
    scopes: [...account.scopes],
    amr: ["oidc"],
  };
}

export class TenantAutoProvisioner {
  private readonly store: AutoProvisionStore;
  /** Apps configured by the most recent successful provision command. */
  private _lastConfiguredApps: string[] = [];

  /** Apps configured by the most recent successful provision command. */
  get lastConfiguredApps(): string[] {
    return this._lastConfiguredApps;
  }

  constructor(private readonly config: FrontdoorConfig) {
    if (!config.autoProvision.storePath) {
      throw new Error("autoprovision_store_path_missing");
    }
    this.store = new AutoProvisionStore(config.autoProvision.storePath);
  }

  private setTenantInConfig(tenant: TenantConfig): void {
    this.config.tenants.set(tenant.id, {
      id: tenant.id,
      runtimeUrl: tenant.runtimeUrl,
      runtimePublicBaseUrl: tenant.runtimePublicBaseUrl,
      runtimeWsUrl: tenant.runtimeWsUrl,
      runtimeSseUrl: tenant.runtimeSseUrl,
      runtimeAuthToken: tenant.runtimeAuthToken,
    });
  }

  private resolveKnownTenant(tenantId: string): TenantRecord | null {
    const normalizedTenantId = normalizeText(tenantId);
    if (!normalizedTenantId) {
      return null;
    }

    const storedTenant = this.store.getTenant(normalizedTenantId);
    if (storedTenant) {
      this.setTenantInConfig(storedTenant);
      return storedTenant;
    }

    const configuredTenant = this.config.tenants.get(normalizedTenantId);
    if (!configuredTenant) {
      return null;
    }

    const tenantRecord: TenantRecord = {
      id: configuredTenant.id,
      runtimeUrl: configuredTenant.runtimeUrl,
      runtimePublicBaseUrl: configuredTenant.runtimePublicBaseUrl,
      runtimeWsUrl: configuredTenant.runtimeWsUrl,
      runtimeSseUrl: configuredTenant.runtimeSseUrl,
      runtimeAuthToken: configuredTenant.runtimeAuthToken,
    };
    this.store.upsertTenant(tenantRecord);
    this.setTenantInConfig(tenantRecord);
    return tenantRecord;
  }

  seedTenantsIntoConfig(): void {
    const tenants = this.store.listTenants();
    for (const tenant of tenants) {
      this.setTenantInConfig(tenant);
    }
  }

  /** Check if an OIDC account already exists (i.e. user has been provisioned before). */
  getOidcAccount(params: { provider: string; subject: string }): OidcAccountRecord | null {
    return this.store.getOidcAccount(params);
  }

  getLatestProvisionRequestByUser(userId: string): ProvisionRequestRecord | null {
    return this.store.getLatestProvisionRequestByUser(userId);
  }

  getLatestProvisionRequestByOidcIdentity(params: {
    provider: string;
    subject: string;
  }): ProvisionRequestRecord | null {
    return this.store.getLatestProvisionRequestByOidcIdentity(params);
  }

  getProvisionRequest(requestId: string): ProvisionRequestRecord | null {
    return this.store.getProvisionRequest(requestId);
  }

  async resolveOrProvision(params: {
    provider: string;
    claims: OidcClaims;
    fallbackPrincipal: Principal | null;
    productId?: string;
  }): Promise<Principal | null> {
    if (!this.config.autoProvision.enabled) {
      return params.fallbackPrincipal;
    }
    const productId = normalizeProductId(params.productId);
    if (params.fallbackPrincipal && !productId) {
      return params.fallbackPrincipal;
    }
    const provider = params.provider.trim().toLowerCase();
    if (!provider) {
      return params.fallbackPrincipal;
    }
    const providers = this.config.autoProvision.providers;
    if (providers.length > 0 && !providers.includes(provider)) {
      return params.fallbackPrincipal;
    }
    const subject = normalizeText(params.claims.sub);
    if (!subject) {
      return params.fallbackPrincipal;
    }

    const existing = this.store.getOidcAccount({ provider, subject });
    const fallbackUserId = normalizeText(params.fallbackPrincipal?.userId);
    const fallbackEntityId = normalizeText(params.fallbackPrincipal?.entityId);
    const entityId = normalizeText(existing?.entityId) || fallbackEntityId || `entity:${provider}:${subject}`;
    const userId = normalizeText(existing?.userId) || fallbackUserId || `oidc:${provider}:${subject}`;
    const roles =
      existing?.roles && existing.roles.length > 0
        ? [...existing.roles]
        : params.fallbackPrincipal?.roles && params.fallbackPrincipal.roles.length > 0
          ? [...params.fallbackPrincipal.roles]
        : this.config.autoProvision.defaultRoles.length > 0
          ? [...this.config.autoProvision.defaultRoles]
          : ["operator"];
    const scopes =
      existing?.scopes && existing.scopes.length > 0
        ? [...existing.scopes]
        : params.fallbackPrincipal?.scopes && params.fallbackPrincipal.scopes.length > 0
          ? [...params.fallbackPrincipal.scopes]
        : this.config.autoProvision.defaultScopes.length > 0
          ? [...this.config.autoProvision.defaultScopes]
          : ["operator.admin"];
    const accountEmail = normalizeText(existing?.email) || normalizeText(params.claims.email) || undefined;
    const accountDisplayName =
      normalizeText(existing?.displayName) || normalizeText(params.claims.name) || undefined;

    const candidateTenantIds: string[] = [];
    if (productId && existing) {
      const productTenant = this.store.getUserProductTenant({
        userId: existing.userId,
        productId,
      });
      if (productTenant) {
        candidateTenantIds.push(productTenant.tenantId);
      }
    } else if (!productId && existing?.tenantId) {
      candidateTenantIds.push(existing.tenantId);
    }

    for (const candidateTenantId of candidateTenantIds) {
      const tenant = this.resolveKnownTenant(candidateTenantId);
      if (!tenant) {
        continue;
      }
      const account: OidcAccountRecord = {
        provider,
        subject,
        userId,
        tenantId: tenant.id,
        entityId,
        email: accountEmail,
        displayName: accountDisplayName,
        roles,
        scopes,
      };
      this.store.upsertOidcAccount(account);
      if (productId) {
        this.store.upsertUserProductTenant({
          userId: account.userId,
          productId,
          tenantId: tenant.id,
        });
      }
      return principalFromAccount(account, params.claims, tenant.id);
    }

    const baseIdentity = normalizeText(params.claims.email) || subject;
    const tenantId = `${this.config.autoProvision.tenantIdPrefix}-${toSlug(baseIdentity)}-${randomUUID().slice(
      0,
      8,
    )}`;

    const command = this.config.autoProvision.command;
    if (!command) {
      throw new Error("autoprovision_command_not_configured");
    }

    const requestId = randomUUID();
    this.store.startProvisionRequest({
      requestId,
      userId,
      provider,
      subject,
      tenantId,
      status: "provisioning",
      stage: "run_command",
    });

    try {
      const commandResult = await runProvisionCommand({
        command,
        payload: {
          request_id: requestId,
          tenant_id: tenantId,
          provider,
          sub: subject,
          email: normalizeText(params.claims.email) || null,
          display_name: normalizeText(params.claims.name) || null,
          user_id: userId,
          entity_id: entityId,
          product_id: productId || null,
          roles,
          scopes,
          runtime_token: {
            issuer: this.config.runtimeTokenIssuer,
            audience: this.config.runtimeTokenAudience,
            secret: this.config.runtimeTokenSecret,
          },
        },
        timeoutMs: this.config.autoProvision.commandTimeoutMs,
      });
      const commandTenantId = normalizeText(commandResult.tenant_id) || tenantId;
      const validated = validateProvisionCommandResult(commandResult);
      const tenant: TenantRecord = {
        id: commandTenantId,
        runtimeUrl: validated.runtimeUrl,
        runtimePublicBaseUrl: validated.runtimePublicBaseUrl,
        runtimeWsUrl: validated.runtimeWsUrl,
        runtimeSseUrl: validated.runtimeSseUrl,
        runtimeAuthToken: validated.runtimeAuthToken,
        stateDir: validated.stateDir,
      };
      this._lastConfiguredApps = validated.configuredApps;

      const account: OidcAccountRecord = {
        provider,
        subject,
        userId,
        tenantId: tenant.id,
        entityId,
        email: normalizeText(params.claims.email) || undefined,
        displayName: normalizeText(params.claims.name) || undefined,
        roles,
        scopes,
      };
      this.store.completeProvisionSuccess({
        requestId,
        tenant,
        account,
        productId: productId || undefined,
        stage: "complete",
      });
      this.setTenantInConfig(tenant);
      return principalFromAccount(account, params.claims);
    } catch (error) {
      this.store.updateProvisionRequest({
        requestId,
        status: "failed",
        stage: "failed",
        tenantId,
        errorText: String(error),
      });
      throw error;
    }
  }

  close(): void {
    this.store.close();
  }
}
