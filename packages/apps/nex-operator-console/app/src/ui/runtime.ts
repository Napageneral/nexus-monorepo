import { buildDeviceAuthPayload } from "../shared/device-auth.ts";
import {
  RUNTIME_CLIENT_MODES,
  RUNTIME_CLIENT_NAMES,
  type RuntimeClientMode,
  type RuntimeClientName,
} from "../shared/client-info.ts";
import { clearDeviceAuthToken, loadDeviceAuthToken, storeDeviceAuthToken } from "./device-auth.ts";
import { loadOrCreateDeviceIdentity, loadExistingMlDsaIdentity, loadOrCreateMlDsaIdentity, signDevicePayload, signMlDsaPayload, type MlDeviceIdentity } from "./device-identity.ts";
import { generateUUID } from "./uuid.ts";

export type RuntimeEventFrame = {
  type: "event";
  event: string;
  payload?: unknown;
  seq?: number;
  stateVersion?: { presence: number; health: number };
};

export type RuntimeResponseFrame = {
  type: "res";
  id: string;
  ok: boolean;
  payload?: unknown;
  error?: { code: string; message: string; details?: unknown };
};

export type RuntimeHelloOk = {
  type: "hello-ok";
  protocol: number;
  features?: { methods?: string[]; events?: string[] };
  snapshot?: unknown;
  auth?: {
    deviceToken?: string;
    role?: string;
    scopes?: string[];
    issuedAtMs?: number;
  };
  policy?: { tickIntervalMs?: number };
};

type Pending = {
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
};

export type RuntimeBrowserClientOptions = {
  url: string;
  requireMlDsa?: boolean;
  token?: string;
  password?: string;
  clientName?: RuntimeClientName;
  clientVersion?: string;
  platform?: string;
  mode?: RuntimeClientMode;
  instanceId?: string;
  onHello?: (hello: RuntimeHelloOk) => void;
  onEvent?: (evt: RuntimeEventFrame) => void;
  onClose?: (info: { code: number; reason: string }) => void;
  onGap?: (info: { expected: number; received: number }) => void;
};

// 4008 = application-defined code (browser rejects 1008 "Policy Violation")
const CONNECT_FAILED_CLOSE_CODE = 4008;

export class RuntimeBrowserClient {
  private ws: WebSocket | null = null;
  private pending = new Map<string, Pending>();
  private closed = false;
  private lastSeq: number | null = null;
  private connection = {
    nonce: null as string | null,
    sent: false,
    handshakeTimer: null as number | null,
    retryTimer: null as number | null,
  };
  private backoffMs = 800;

  private statusScope?: string;

  constructor(private opts: RuntimeBrowserClientOptions) {}

  // Protocol 3 on an opt-in Rust server. Use the current HTTPS origin and an
  // existing device for exactly one authorized read. No login UI or enrollment.
  static async readStatus(method: "runtime.health" | "jobs.status", ledgerToken: string): Promise<unknown> {
    if (location.protocol !== "https:" || (method !== "runtime.health" && method !== "jobs.status")) {
      throw new Error("Status reads require an HTTPS console and a supported method");
    }
    if (!ledgerToken || ledgerToken.trim() !== ledgerToken || ledgerToken.includes("|")) {
      throw new Error("Status reads require a scoped operator token");
    }
    let timer: number | undefined;
    let client: RuntimeBrowserClient | undefined;
    try {
      return await new Promise<unknown>((resolve, reject) => {
        const failed = () => reject(new Error("Status read failed"));
        const reader = new RuntimeBrowserClient({
          url: `wss://${location.host}/`,
          requireMlDsa: true,
          mode: RUNTIME_CLIENT_MODES.UI,
          token: ledgerToken,
          onHello: (hello) => {
            if (hello?.type !== "hello-ok" || hello.protocol !== 3 || hello.auth ||
                !hello.features?.methods?.includes(method)) return failed();
            reader.request(method, {}).then(resolve, failed);
          },
          onClose: failed,
        });
        client = reader;
        reader.statusScope = `core.${method}.read`;
        timer = window.setTimeout(failed, 25_000);
        reader.start();
      });
    } finally {
      if (timer !== undefined) window.clearTimeout(timer);
      client?.stop();
    }
  }

  start() {
    this.closed = false;
    this.connect();
  }

  stop() {
    this.closed = true;
    const socket = this.ws;
    this.ws = null;
    this.clearHandshake();
    if (this.connection.retryTimer !== null) window.clearTimeout(this.connection.retryTimer);
    this.connection.retryTimer = null;
    socket?.close();
    this.flushPending(new Error("runtime client stopped"));
  }

  get connected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private connect() {
    if (this.closed || this.ws || this.connection.retryTimer !== null) {
      return;
    }
    if (this.opts.requireMlDsa && new URL(this.opts.url).protocol !== "wss:") {
      throw new Error("ML-DSA device authentication requires WSS");
    }
    const socket = new WebSocket(this.opts.url);
    this.ws = socket;
    this.lastSeq = null;
    socket.addEventListener("open", () => {
      if (socket === this.ws) this.queueConnect(socket);
    });
    socket.addEventListener("message", (ev) => {
      if (socket === this.ws) this.handleMessage(String(ev.data ?? ""));
    });
    socket.addEventListener("close", (ev) => {
      if (socket !== this.ws) return;
      this.clearHandshake();
      const reason = String(ev.reason ?? "");
      this.ws = null;
      this.flushPending(new Error(`runtime closed (${ev.code}): ${reason}`));
      this.opts.onClose?.({ code: ev.code, reason });
      if (!this.statusScope) this.scheduleReconnect();
    });
    socket.addEventListener("error", () => {
      // ignored; close handler will fire
    });
  }

  private scheduleReconnect() {
    if (this.closed || this.ws || this.connection.retryTimer !== null) {
      return;
    }
    const delay = Math.round(this.backoffMs * (0.8 + Math.random() * 0.2));
    this.backoffMs = Math.min(this.backoffMs * 1.7, 15_000);
    this.connection.retryTimer = window.setTimeout(() => {
      this.connection.retryTimer = null;
      this.connect();
    }, delay);
  }

  private flushPending(err: Error) {
    for (const [, p] of this.pending) {
      p.reject(err);
    }
    this.pending.clear();
  }

  private clearHandshake() {
    if (this.connection.handshakeTimer !== null) window.clearTimeout(this.connection.handshakeTimer);
    this.connection.handshakeTimer = null;
  }

  private sendConnect() {
    const socket = this.ws;
    if (!socket || this.connection.sent) return;
    this.connection.sent = true;
    this.clearHandshake();
    this.connection.handshakeTimer = window.setTimeout(() => {
      if (this.ws === socket) socket.close(CONNECT_FAILED_CLOSE_CODE, "hello timeout");
    }, 15_000);
    void this.handshake(socket).catch(() => {
      if (this.ws === socket) socket.close(CONNECT_FAILED_CLOSE_CODE, "connect failed");
    });
  }

  private async handshake(socket: WebSocket) {
    // crypto.subtle is only available in secure contexts (HTTPS, localhost).
    // Over plain HTTP, we skip device identity and fall back to token-only auth.
    // Runtimes may reject this unless runtime.operatorConsole.allowInsecureAuth is enabled.
    const isSecureContext = typeof crypto !== "undefined" && !!crypto.subtle;

    const ml = this.opts.requireMlDsa === true;
    if (ml && (!isSecureContext || !this.connection.nonce)) {
      throw new Error("ML-DSA device authentication requires secure WebCrypto, WSS and a nonce");
    }

    const scopes = this.statusScope ? [this.statusScope] : ["operator.admin", "operator.approvals"];
    const role = "operator";
    let deviceIdentity: Awaited<ReturnType<typeof loadOrCreateDeviceIdentity>> | MlDeviceIdentity | null = null;
    let canFallbackToShared = false;
    let authToken = this.opts.token;

    if (this.statusScope) {
      deviceIdentity = await loadExistingMlDsaIdentity();
      if (this.ws !== socket || !this.connected) return;
    } else if (isSecureContext) {
      deviceIdentity = ml ? await loadOrCreateMlDsaIdentity() : await loadOrCreateDeviceIdentity();
      if (this.ws !== socket || !this.connected) return;
      const storedToken = loadDeviceAuthToken({
        deviceId: deviceIdentity.deviceId,
        ml,
        role,
      })?.token;
      authToken = storedToken ?? this.opts.token;
      canFallbackToShared = Boolean(storedToken && this.opts.token);
    }
    const auth =
      authToken || this.opts.password
        ? {
            token: authToken,
            password: this.opts.password,
          }
        : undefined;

    let device:
      | {
          id: string;
          publicKey: string;
          signature: string;
          signatureAlgorithm?: "ml-dsa-65";
          signedAt: number;
          nonce: string | undefined;
        }
      | undefined;

    if (isSecureContext && deviceIdentity) {
      const signedAtMs = Date.now();
      const nonce = this.connection.nonce ?? undefined;
      const payload = buildDeviceAuthPayload({
        deviceId: deviceIdentity.deviceId,
        version: ml ? "v3" : undefined,
        clientId: this.opts.clientName ?? RUNTIME_CLIENT_NAMES.OPERATOR_CONSOLE,
        clientMode: this.opts.mode ?? RUNTIME_CLIENT_MODES.WEBCHAT,
        role,
        scopes,
        signedAtMs,
        token: authToken ?? null,
        nonce,
      });
      const signature = typeof deviceIdentity.privateKey === "string"
        ? await signDevicePayload(deviceIdentity.privateKey, payload)
        : await signMlDsaPayload(deviceIdentity.privateKey, payload);
      if (this.ws !== socket || !this.connected) return;
      device = {
        id: deviceIdentity.deviceId,
        publicKey: deviceIdentity.publicKey,
        signature,
        ...(ml ? { signatureAlgorithm: "ml-dsa-65" as const } : {}),
        signedAt: signedAtMs,
        nonce,
      };
    }
    const params = {
      minProtocol: 3,
      maxProtocol: 3,
      client: {
        id: this.opts.clientName ?? RUNTIME_CLIENT_NAMES.OPERATOR_CONSOLE,
        version: this.opts.clientVersion ?? "dev",
        platform: this.opts.platform ?? navigator.platform ?? "web",
        mode: this.opts.mode ?? RUNTIME_CLIENT_MODES.WEBCHAT,
        instanceId: this.opts.instanceId,
      },
      role,
      scopes,
      device,
      caps: [],
      auth,
      userAgent: navigator.userAgent,
      locale: navigator.language,
    };

    await this.request<RuntimeHelloOk>("connect", params)
      .then((hello) => {
        if (this.ws !== socket || !this.connected) return;
        this.clearHandshake();
        if (!this.statusScope && hello?.auth?.deviceToken && deviceIdentity) {
          storeDeviceAuthToken({
            deviceId: deviceIdentity.deviceId,
            ml,
            role: hello.auth.role ?? role,
            token: hello.auth.deviceToken,
            scopes: hello.auth.scopes ?? [],
          });
        }
        this.backoffMs = 800;
        this.opts.onHello?.(hello);
      })
      .catch(() => {
        if (this.ws !== socket || !this.connected) return;
        if (canFallbackToShared && deviceIdentity) {
          clearDeviceAuthToken({ deviceId: deviceIdentity.deviceId, ml, role });
        }
        socket.close(CONNECT_FAILED_CLOSE_CODE, "connect failed");
      });
  }

  private handleMessage(raw: string) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }

    const frame = parsed as { type?: unknown };
    if (frame.type === "event") {
      const evt = parsed as RuntimeEventFrame;
      if (evt.event === "connect.challenge") {
        const payload = evt.payload as { nonce?: unknown } | undefined;
        const nonce = payload && typeof payload.nonce === "string" ? payload.nonce : null;
        if (nonce) {
          this.connection.nonce = nonce;
          this.sendConnect();
        }
        return;
      }
      const seq = typeof evt.seq === "number" ? evt.seq : null;
      if (seq !== null) {
        if (this.lastSeq !== null && seq > this.lastSeq + 1) {
          this.opts.onGap?.({ expected: this.lastSeq + 1, received: seq });
        }
        this.lastSeq = seq;
      }
      try {
        this.opts.onEvent?.(evt);
      } catch (err) {
        console.error("[runtime] event handler error:", err);
      }
      return;
    }

    if (frame.type === "res") {
      const res = parsed as RuntimeResponseFrame;
      const pending = this.pending.get(res.id);
      if (!pending) {
        return;
      }
      this.pending.delete(res.id);
      if (res.ok) {
        pending.resolve(res.payload);
      } else {
        pending.reject(new Error(res.error?.message ?? "request failed"));
      }
      return;
    }
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("runtime not connected"));
    }
    const id = generateUUID();
    const frame = { type: "req", id, method, params };
    const p = new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (v) => resolve(v as T), reject });
    });
    try {
      this.ws.send(JSON.stringify(frame));
    } catch (error) {
      this.pending.get(id)?.reject(error);
      this.pending.delete(id);
    }
    return p;
  }

  private queueConnect(socket: WebSocket) {
    this.connection.nonce = null;
    this.connection.sent = false;
    this.clearHandshake();
    this.connection.handshakeTimer = window.setTimeout(() => {
      if (socket !== this.ws) return;
      if (this.opts.requireMlDsa) socket.close(CONNECT_FAILED_CLOSE_CODE, "device challenge timeout");
      else this.sendConnect();
    }, this.opts.requireMlDsa ? 15_000 : 750);
  }
}
