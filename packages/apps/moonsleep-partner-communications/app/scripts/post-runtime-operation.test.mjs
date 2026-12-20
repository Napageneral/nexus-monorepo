import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { postRuntimeOperation } from "./post-runtime-operation.mjs";

test("runtime replies are consumed even for malformed or failed responses", async (t) => {
  const responses = [
    Response.json({ ok: true }),
    Response.json({ error: { code: "invalid" } }, { status: 400 }),
    new Response("unavailable", { status: 503 }),
  ];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "http://runtime.invalid/runtime/operations/record.ingest");
    assert.equal(init.method, "POST");
    assert.equal(init.headers.authorization, "Bearer fixture");
    assert.equal(init.body, '{"id":1}');
    return responses.shift();
  });
  for (const expected of [{ ok: true }, { error: { code: "invalid" } }, null]) {
    const { response, result } = await postRuntimeOperation(
      "http://runtime.invalid/", "fixture", "record.ingest", { id: 1 },
    );
    assert.equal(response.bodyUsed, true);
    assert.deepEqual(result, expected);
  }
});

test("deadline aborts a stalled response body and closes the peer without replay", {
  timeout: 5000,
}, async (t) => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms) => {
    assert.equal(ms, 60_000);
    return timeout(250);
  });
  let attempts = 0;
  const server = createServer((req, res) => {
    attempts++;
    req.resume();
    res.write('{"ok":');
    res.on("close", () => server.emit("peerClosed"));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const closed = once(server, "peerClosed");
  const url = `http://127.0.0.1:${server.address().port}`;
  await assert.rejects(postRuntimeOperation(url, "fixture", "record.ingest", {}), {
    name: /^(AbortError|TimeoutError)$/,
  });
  await closed;
  assert.equal(attempts, 1);
});
