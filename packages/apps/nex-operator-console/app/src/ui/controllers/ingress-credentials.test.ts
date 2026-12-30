import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createIngressCredential,
  loadIngressCredentials,
  revokeIngressCredential,
  rotateIngressCredential,
  type IngressCredentialsState,
} from "./ingress-credentials.ts";

function createState(overrides: Partial<IngressCredentialsState> = {}): IngressCredentialsState {
  return {
    client: null,
    connected: true,
    ingressCredentialsLoading: false,
    ingressCredentialsError: null,
    ingressCredentials: [],
    ingressCredentialsEntityIdFilter: "",
    ingressCredentialCreateEntityId: "",
    ingressCredentialCreateRole: "customer",
    ingressCredentialCreateScopes: "ingress.chat",
    ingressCredentialCreateLabel: "",
    ingressCredentialCreateExpiresAt: "",
    ingressCredentialCreating: false,
    ingressCredentialBusyId: null,
    ...overrides,
  };
}

function deferredList() {
  let resolve!: (result: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function listResult(id: string, entityId = "ent_1") {
  return { tokens: [{ id, entityId, role: "customer", createdAt: 10 }] };
}

function pendingLists() {
  const first = deferredList();
  const second = deferredList();
  const request = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const state = createState({
    client: { request } as unknown as IngressCredentialsState["client"],
    ingressCredentialsEntityIdFilter: "ent_1",
  });
  return { state, request, first, second };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("loadIngressCredentials", () => {
  it("keeps the newer entity's rows when the old list arrives last", async () => {
    const { state, request, first, second } = pendingLists();
    const a = loadIngressCredentials(state);
    state.ingressCredentialsEntityIdFilter = " ent_2 ";
    const b = loadIngressCredentials(state);
    state.ingressCredentialsEntityIdFilter = "ent_2";
    await loadIngressCredentials(state);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenNthCalledWith(
      2,
      "auth.tokens.list",
      expect.objectContaining({ entityId: "ent_2" }),
    );

    const fresh = listResult("tok_new", "ent_2");
    second.resolve(fresh);
    await b;
    expect(state.ingressCredentials).toEqual(fresh.tokens);
    expect(state.ingressCredentialsLoading).toBe(false);
    first.resolve(listResult("tok_old"));
    await a;
    expect(state.ingressCredentials).toEqual(fresh.tokens);
    expect(state.ingressCredentialsError).toBeNull();
    expect(state.ingressCredentialsLoading).toBe(false);
  });

  it("ignores a stale rejection while the new entity is loading", async () => {
    const { state, first, second } = pendingLists();
    const a = loadIngressCredentials(state);
    state.ingressCredentialsEntityIdFilter = "ent_2";
    const b = loadIngressCredentials(state);
    first.reject(new Error("old failure"));
    await a;
    expect(state.ingressCredentials).toEqual([]);
    expect(state.ingressCredentialsError).toBeNull();
    expect(state.ingressCredentialsLoading).toBe(true);

    second.reject(new Error("new failure"));
    await b;
    expect(state.ingressCredentialsError).toBe("Error: new failure");
    expect(state.ingressCredentialsLoading).toBe(false);
  });

  it.each([
    ["client replacement", { client: { request: vi.fn() } }],
    ["disconnect", { connected: false }],
    ["filter edit", { ingressCredentialsEntityIdFilter: "ent_2" }],
  ])("discards a pending list after %s even without a new request", async (_, change) => {
    const { state, first } = pendingLists();
    const load = loadIngressCredentials(state);
    Object.assign(state, change);
    first.resolve(listResult("tok_old"));
    await load;
    expect(state.ingressCredentials).toEqual([]);
    expect(state.ingressCredentialsError).toBeNull();
    expect(state.ingressCredentialsLoading).toBe(false);
  });

  it("preserves the displayed error when a quiet list fails", async () => {
    const { state, first } = pendingLists();
    state.ingressCredentialsError = "Existing error";
    const load = loadIngressCredentials(state, { quiet: true });
    first.reject(new Error("background failure"));
    await load;
    expect(state.ingressCredentialsError).toBe("Existing error");
    expect(state.ingressCredentialsLoading).toBe(false);
  });

  it("loads and sorts ingress credentials", async () => {
    const request = vi.fn().mockResolvedValue({
      credentials: [
        {
          id: "token-old",
          audience: "ingress",
          entityId: "ent_1",
          role: "customer",
          scopes: ["ingress.chat"],
          label: null,
          createdAt: 10,
          lastUsedAt: null,
          expiresAt: null,
          revokedAt: null,
        },
        {
          id: "token-new",
          audience: "ingress",
          entityId: "ent_1",
          role: "customer",
          scopes: ["ingress.chat"],
          label: "recent",
          createdAt: 20,
          lastUsedAt: null,
          expiresAt: null,
          revokedAt: null,
        },
      ],
    });
    const state = createState({
      client: { request } as unknown as IngressCredentialsState["client"],
      ingressCredentialsEntityIdFilter: " ent_1 ",
    });

    await loadIngressCredentials(state);

    expect(request).toHaveBeenCalledWith("auth.tokens.list", {
      entityId: "ent_1",
      includeRevoked: false,
      includeExpired: false,
      limit: 500,
      offset: 0,
    });
    expect(state.ingressCredentials.map((entry) => entry.id)).toEqual(["token-new", "token-old"]);
  });
});

describe("createIngressCredential", () => {
  it("requires an entity id", async () => {
    const request = vi.fn();
    const state = createState({
      client: { request } as unknown as IngressCredentialsState["client"],
      ingressCredentialCreateEntityId: "  ",
    });

    await createIngressCredential(state);

    expect(request).not.toHaveBeenCalled();
    expect(state.ingressCredentialsError).toBe("Entity ID is required.");
  });

  it("creates a credential, prompts with token, and refreshes list", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, token: "nex_test_token" })
      .mockResolvedValueOnce({ credentials: [] });
    const promptSpy = vi.spyOn(window, "prompt").mockReturnValue("");
    const state = createState({
      client: { request } as unknown as IngressCredentialsState["client"],
      ingressCredentialCreateEntityId: "ent_123",
      ingressCredentialCreateRole: "customer",
      ingressCredentialCreateScopes: "ingress.chat, ingress.search",
      ingressCredentialCreateLabel: "customer api",
      ingressCredentialCreateExpiresAt: "2026-03-01T12:30",
    });

    await createIngressCredential(state);

    expect(request).toHaveBeenNthCalledWith(1, "auth.tokens.create", {
      entityId: "ent_123",
      role: "customer",
      scopes: ["ingress.chat", "ingress.search"],
      label: "customer api",
      expiresAt: expect.any(Number),
    });
    expect(request).toHaveBeenNthCalledWith(2, "auth.tokens.list", {
      entityId: undefined,
      includeRevoked: false,
      includeExpired: false,
      limit: 500,
      offset: 0,
    });
    expect(promptSpy).toHaveBeenCalledWith(
      "New ingress token (copy and store securely):",
      "nex_test_token",
    );
    expect(state.ingressCredentialCreateLabel).toBe("");
    expect(state.ingressCredentialCreateScopes).toBe("");
    expect(state.ingressCredentialCreateExpiresAt).toBe("");
  });
});

describe("revokeIngressCredential", () => {
  it("refreshes the same entity after one revoke and ignores the pre-revoke list", async () => {
    const before = deferredList();
    const fresh = listResult("tok_remaining");
    const request = vi
      .fn()
      .mockReturnValueOnce(before.promise)
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce(fresh);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const state = createState({
      client: { request } as unknown as IngressCredentialsState["client"],
      ingressCredentialsEntityIdFilter: "ent_1",
    });
    const old = loadIngressCredentials(state);
    await revokeIngressCredential(state, "tok_revoked");
    expect(request.mock.calls).toEqual([
      ["auth.tokens.list", expect.objectContaining({ entityId: "ent_1" })],
      ["auth.tokens.revoke", { id: "tok_revoked" }],
      ["auth.tokens.list", expect.objectContaining({ entityId: "ent_1" })],
    ]);
    expect(state.ingressCredentials).toEqual(fresh.tokens);
    expect(state.ingressCredentialBusyId).toBeNull();
    expect(state.ingressCredentialsLoading).toBe(false);

    before.resolve(listResult("tok_revoked"));
    await old;
    expect(state.ingressCredentials).toEqual(fresh.tokens);
    expect(state.ingressCredentialsError).toBeNull();
    expect(state.ingressCredentialsLoading).toBe(false);
  });

  it("does nothing when revoke is canceled", async () => {
    const request = vi.fn();
    vi.spyOn(window, "confirm").mockReturnValue(false);
    const state = createState({
      client: { request } as unknown as IngressCredentialsState["client"],
    });

    await revokeIngressCredential(state, "tok_123");

    expect(request).not.toHaveBeenCalled();
  });
});

describe("rotateIngressCredential", () => {
  it("rotates, prompts with token, and refreshes list", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, token: "nex_rotated_token" })
      .mockResolvedValueOnce({ credentials: [] });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const promptSpy = vi.spyOn(window, "prompt").mockReturnValue("");
    const state = createState({
      client: { request } as unknown as IngressCredentialsState["client"],
    });

    await rotateIngressCredential(state, "tok_rotate");

    expect(request).toHaveBeenNthCalledWith(1, "auth.tokens.rotate", { id: "tok_rotate" });
    expect(request).toHaveBeenNthCalledWith(2, "auth.tokens.list", {
      entityId: undefined,
      includeRevoked: false,
      includeExpired: false,
      limit: 500,
      offset: 0,
    });
    expect(promptSpy).toHaveBeenCalledWith(
      "Rotated ingress token (copy and store securely):",
      "nex_rotated_token",
    );
  });
});
