import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RuntimeBrowserClient } from "./runtime";
import { handleDisconnected } from "./app-lifecycle";
import { connectRuntime } from "./app-runtime";
import { loadOrCreateDeviceIdentity } from "./device-identity";

const sockets: Socket[] = [];
class Socket extends EventTarget {
  static OPEN = 1;
  readyState = 1;
  send = vi.fn<(frame: string) => void>();
  close = vi.fn(() => { this.readyState = 3; });
  constructor() {
    super();
    sockets.push(this);
  }
  open() { this.dispatchEvent(new Event("open")); }
  message(frame: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }
  closed() {
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code: 1012 }));
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", Socket);
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  sockets.length = 0;
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function detach(client: RuntimeBrowserClient) {
  const host = { client, connected: true, hello: {}, popStateHandler: () => {} };
  handleDisconnected(host as unknown as Parameters<typeof handleDisconnected>[0]);
  expect(host).toMatchObject({ client: null, connected: false, hello: null });
  expect(vi.getTimerCount()).toBe(0);
}

it("detaches before handshake and while backing off, with one socket per start", async () => {
  const client = new RuntimeBrowserClient({ url: "ws://test.invalid" });
  client.start();
  client.start();
  sockets[0].open();
  detach(client);
  expect(sockets[0].close).toHaveBeenCalledOnce();
  client.start();
  sockets[1].closed();
  expect(vi.getTimerCount()).toBe(1);
  detach(client);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sockets).toHaveLength(2);
});

it("ignores late signing, events, open and close on a retired socket after a new hello", async () => {
  await loadOrCreateDeviceIdentity();
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  let delayed = false;
  // Hold the first signing digest after identity lookup. All work uses
  // Chromium's own implementation and an ephemeral browser profile.
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (algorithm, input) => {
    if (algorithm === "SHA-512" && !delayed) {
      delayed = true;
      await gate;
    }
    return digest(algorithm, input);
  });
  const onEvent = vi.fn(), onClose = vi.fn(), onHello = vi.fn();
  const client = new RuntimeBrowserClient({ url: "ws://test.invalid", onEvent, onClose, onHello });
  const handshake = vi.spyOn(client as unknown as { handshake(socket: Socket): Promise<void> }, "handshake");
  client.start();
  const [old] = sockets;
  old.open();
  await vi.advanceTimersByTimeAsync(750);
  await vi.waitFor(() => expect(delayed).toBe(true));
  detach(client);
  client.start();
  const current = sockets[1];
  current.open();
  await vi.advanceTimersByTimeAsync(750);
  await vi.waitFor(() => expect(current.send).toHaveBeenCalledOnce());
  const { id } = JSON.parse(current.send.mock.calls[0][0]);
  current.message({ type: "res", id, ok: true, payload: { protocol: 3 } });
  await Promise.resolve();
  old.open();
  old.message({ type: "event", event: "old" });
  old.closed();
  finish();
  await handshake.mock.results[0].value;
  await vi.advanceTimersByTimeAsync(16000);
  expect(onHello).toHaveBeenCalledOnce();
  expect(onEvent).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  expect(current.send).toHaveBeenCalledOnce();
  expect(current.close).not.toHaveBeenCalled();
  expect(sockets).toHaveLength(2);
  detach(client);
});

it("retires host callbacks before closing the old client", () => {
  const host = { settings: { runtimeUrl: "ws://test.invalid", token: "" }, password: "" } as unknown as Parameters<typeof connectRuntime>[0];
  connectRuntime(host);
  const old = host.client!;
  const options = Reflect.get(old, "opts");
  connectRuntime(host);
  host.connected = true;
  options.onClose({ code: 1006 });
  options.onGap({ expected: 1, received: 3 });
  options.onHello({});
  options.onEvent({ event: "old" });
  expect(host.connected).toBe(true);
  expect(host.lastError).toBeNull();
  expect(host.hello).toBeNull();
  host.client?.stop();
});

it("bounds jitter, caps retries, resets on hello and closes a silent peer", async () => {
  const client = new RuntimeBrowserClient({ url: "ws://test.invalid" });
  client.start();
  for (let i = 0; i < 8; i++) {
    const delay = Math.round(Math.min(800 * 1.7 ** i, 15000) * 0.9);
    sockets[i].closed();
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(sockets).toHaveLength(i + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(i + 2);
  }
  const socket = sockets[8];
  socket.open();
  await vi.advanceTimersByTimeAsync(750);
  await vi.waitFor(() => expect(socket.send).toHaveBeenCalledOnce());
  const { id } = JSON.parse(socket.send.mock.calls[0][0]);
  socket.message({ type: "res", id, ok: true, payload: {} });
  await Promise.resolve();
  socket.closed();
  await vi.advanceTimersByTimeAsync(720);
  const next = sockets[9];
  next.open();
  next.send.mockImplementationOnce(() => { throw Error("failed send"); });
  await expect(client.request("test")).rejects.toThrow("failed send");
  expect(Reflect.get(client, "pending").size).toBe(0);
  await vi.advanceTimersByTimeAsync(15750);
  expect(next.close).toHaveBeenCalledOnce();
  detach(client);
});

it("requires WSS and a fresh challenge for a pinned ML-DSA client", async () => {
  expect(() => new RuntimeBrowserClient({ url: "ws://test.invalid", requireMlDsa: true }).start())
    .toThrow(/WSS/);
  const client = new RuntimeBrowserClient({ url: "wss://test.invalid", requireMlDsa: true });
  client.start();
  const [socket] = sockets;
  socket.open();
  await vi.advanceTimersByTimeAsync(15000);
  expect(socket.send).not.toHaveBeenCalled();
  expect(socket.close).toHaveBeenCalledOnce();
  client.stop();
});

it("keeps the Ed25519 login separate and signs the v3 challenge with a persistent key", async (ctx) => {
  const alg = { name: "ML-DSA-65" };
  try {
    await crypto.subtle.generateKey(alg, false, ["sign", "verify"]);
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotSupportedError") return ctx.skip();
    throw error;
  }
  const { loadOrCreateMlDsaIdentity } = await import("./device-identity");
  const prior = await loadOrCreateDeviceIdentity();
  const [first, concurrent] = await Promise.all([loadOrCreateMlDsaIdentity(), loadOrCreateMlDsaIdentity()]);
  expect(first.deviceId).toEqual(concurrent.deviceId);
  expect(first.privateKey.extractable).toBe(false);
  expect((await loadOrCreateMlDsaIdentity()).deviceId).toBe(first.deviceId);

  const client = new RuntimeBrowserClient({ url: "wss://test.invalid", requireMlDsa: true });
  client.start();
  const [socket] = sockets;
  socket.open();
  socket.message({ type: "event", event: "connect.challenge", payload: { nonce: "fresh" } });
  await vi.waitFor(() => expect(socket.send).toHaveBeenCalledOnce());
  const { params, id } = JSON.parse(socket.send.mock.calls[0][0]);
  const d = params.device;
  expect(d).toMatchObject({ id: first.deviceId, nonce: "fresh", signatureAlgorithm: "ml-dsa-65" });
  const decode = (value: string) =>
    Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw-public" as KeyFormat, decode(d.publicKey), alg, false, ["verify"]);
  const msg = ["v3", d.id, params.client.id, params.client.mode, params.role, params.scopes.join(","),
    String(d.signedAt), params.auth?.token ?? "", "fresh", "ml-dsa-65"].join("|");
  const verify = (s: string) => crypto.subtle.verify(alg, key, decode(d.signature), new TextEncoder().encode(s));
  expect(await verify(msg)).toBe(true);
  expect(await verify(msg.replace("|fresh|", "|other|"))).toBe(false);
  expect(await verify(msg.replace("|ml-dsa-65", ""))).toBe(false);
  socket.message({ type: "res", id, ok: true, payload: { protocol: 3 } });
  await Promise.resolve();
  client.stop();
  expect((await loadOrCreateDeviceIdentity()).deviceId).toBe(prior.deviceId);
});

it("refuses unsupported status methods and missing tokens before opening a socket", async () => {
  await expect(RuntimeBrowserClient.readStatus("auth.tokens.create" as "jobs.status", "test"))
    .rejects.toThrow();
  await expect(RuntimeBrowserClient.readStatus("runtime.health", ""))
    .rejects.toThrow();
  if (location.protocol !== "https:") {
    await expect(RuntimeBrowserClient.readStatus("jobs.status", "test")).rejects.toThrow("HTTPS");
  }
  expect(sockets).toHaveLength(0);
});
