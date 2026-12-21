import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { smokePackage } from "./smoke.js";

const options = {
  targetPath: fileURLToPath(new URL("../../apps/nex-operator-console/app/", import.meta.url)),
  frontdoorOrigin: "https://frontdoor.invalid",
  apiToken: "fixture",
  serverId: "server",
};

test("caller cancellation reaches the in-flight request and prevents subsequent calls", async () => {
  const caller = new AbortController();
  const reason = new Error("stop smoke");
  let attempts = 0;
  const run = () => smokePackage({ ...options, signal: caller.signal }, async (_, init) => {
    attempts++;
    assert.ok(init?.signal);
    caller.abort(reason);
    init.signal.throwIfAborted();
    throw new Error("caller was ignored");
  });
  await assert.rejects(run(), (error) => error === reason);
  await assert.rejects(run(), (error) => error === reason);
  assert.equal(attempts, 1);
});

test("a silent install expires without replay", { timeout: 3000 }, async (t) => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, 120_000);
    return timeout(250);
  });
  const methods: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    methods.push(req.method);
    req.resume();
    if (methods.length === 1) res.end('{"install_status":"not_installed"}');
    // The install peer accepts the request but never sends headers.
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const frontdoorOrigin = `http://127.0.0.1:${address.port}`;
  await assert.rejects(smokePackage({ ...options, frontdoorOrigin }), { name: "TimeoutError" });
  assert.deepEqual(methods, ["GET", "POST"]);
});

test("consumes every success and error response before returning", async () => {
  const installed = { install_status: "installed" };
  const responses = [
    Response.json(installed),
    Response.json(installed),
    Response.json({ runtime: { http_base_url: "https://runtime.invalid" }, access_token: "test" }),
    new Response("unavailable", { status: 503 }),
  ];
  const signals = new Set<AbortSignal>();
  let index = 0;
  await assert.rejects(smokePackage(options, async (_, init) => {
    assert.ok(init?.signal);
    signals.add(init.signal);
    return responses[index++];
  }), /503 .*unavailable/);
  assert.equal(signals.size, responses.length);
  assert.ok(responses.every((response) => response.bodyUsed));
});
