import { getEventListeners, once } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { describe, expect, it, vi } from "vitest";
import { AdapterServeSession } from "./serve.js";

describe("adapter input lifetime", () => {
  const limit = 4 * 1024 * 1024;
  const cancel = (id: string) => JSON.stringify({ type: "invoke.cancel", request_id: id });

  function startReader() {
    const stdin = new PassThrough();
    const controller = new AbortController();
    const session = new AdapterServeSession({
      stdin,
      stdout: process.stdout,
      signal: controller.signal,
    });
    const ids: string[] = [];
    const running = session.serve({
      onCancel({ request_id }) {
        ids.push(request_id);
      },
    });
    function expectCleanup() {
      for (const event of ["data", "end", "error", "close"]) {
        expect(stdin.listenerCount(event)).toBe(0);
      }
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    }
    return { stdin, controller, running, ids, expectCleanup };
  }

  it("dispatches exactly 4 MiB split inside a UTF-8 character and across CRLF", async () => {
    const { stdin, running, ids, expectCleanup } = startReader();
    const id = "🌙";
    const record = Buffer.from(cancel(id));
    const split = record.indexOf(id) + 2;
    stdin.write(Buffer.alloc(limit - record.length, 0x20));
    stdin.write(record.subarray(0, split));
    stdin.write(record.subarray(split));
    stdin.write("\r");
    stdin.end("\n" + cancel("next") + "\n");
    await running;
    expect(ids).toEqual([id, "next"]);
    expectCleanup();
  });

  it("skips blank lines and preserves order across split CRLF, batched frames and EOF", async () => {
    const { stdin, running, ids, expectCleanup } = startReader();
    stdin.write(cancel("first") + "\r");
    stdin.write("\n\n \t\r\n" + cancel("second") + "\n" + cancel("third") + "\n");
    stdin.end(cancel("last"));
    await running;
    expect(ids).toEqual(["first", "second", "third", "last"]);
    expectCleanup();
  });

  it("rejects the first excess byte without waiting for a delimiter or EOF", async () => {
    const { stdin, running, ids, expectCleanup } = startReader();
    const record = Buffer.from(cancel("private-🌙"));
    stdin.write(record);
    stdin.write(Buffer.alloc(limit - record.length, 0x20));
    stdin.write(" ");
    await expect(running).rejects.toMatchObject({ message: "Adapter input frame exceeds 4 MiB" });
    expectCleanup();
    expect(stdin.destroyed).toBe(false);
    expect(stdin.writableEnded).toBe(false);
    stdin.end("\n" + cancel("later") + "\n");
    expect(ids).toEqual([]);
  });

  it("never dispatches an oversized frame or a later frame in the same chunk", async () => {
    const { stdin, running, ids, expectCleanup } = startReader();
    stdin.setEncoding("utf8");
    const record = cancel("private-🌙");
    const padding = " ".repeat(limit + 1 - Buffer.byteLength(record));
    stdin.end(record + padding + "\n" + cancel("later") + "\n");
    await expect(running).rejects.toThrow("exceeds 4 MiB");
    expect(ids).toEqual([]);
    expectCleanup();
  });

  it("counts a lone trailing CR as payload at EOF", async () => {
    const { stdin, running, ids, expectCleanup } = startReader();
    const record = cancel("private");
    stdin.write(Buffer.alloc(limit - Buffer.byteLength(record), 0x20));
    stdin.end(record + "\r");
    await expect(running).rejects.toThrow("exceeds 4 MiB");
    expect(ids).toEqual([]);
    expectCleanup();
  });

  it("stops mid-frame on abort without closing caller-owned stdin", async () => {
    const { stdin, controller, running, ids, expectCleanup } = startReader();
    stdin.write('{"type":"invoke.cancel",');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stdin.listenerCount("data")).toBe(1);
    controller.abort();
    expectCleanup();
    await running;
    expect(stdin.destroyed).toBe(false);
    expect(stdin.writableEnded).toBe(false);
    const next = new AdapterServeSession({ stdin, stdout: process.stdout });
    const onCancel = vi.fn();
    const restarted = next.serve({ onCancel });
    stdin.end(cancel("later") + "\n");
    await restarted;
    expect(onCancel).toHaveBeenCalledWith({ type: "invoke.cancel", request_id: "later" });
    expect(ids).toEqual([]);
    expectCleanup();
  });

  it.each(["stream", "parse"])("releases the reader on %s failure", async (failure) => {
    const { stdin, running, expectCleanup } = startReader();
    if (failure === "stream") {
      stdin.destroy(new Error("input failed"));
      await expect(running).rejects.toThrow("input failed");
    } else {
      stdin.write("private-invalid-input\n");
      await expect(running).rejects.toThrow(SyntaxError);
      await expect(running).rejects.not.toThrow("private");
      expect(stdin.destroyed).toBe(false);
      stdin.end();
    }
    expectCleanup();
  });
});

function outputSession(stdout: Writable) {
  const stdin = new PassThrough();
  const controller = new AbortController();
  const session = new AdapterServeSession({
    stdin,
    stdout: stdout as NodeJS.WriteStream,
    signal: controller.signal,
  });
  function expectCleanup() {
    for (const event of ["drain", "error", "close", "finish"]) {
      expect(stdout.listenerCount(event)).toBe(0);
    }
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  }
  return { session, stdin, controller, expectCleanup };
}

describe("adapter serve output", () => {
  it("bounds pending bytes and preserves all 500 awaited 16 KiB records in order", async () => {
    const chunks: Buffer[] = [];
    const stdout = new Writable({
      highWaterMark: 64 * 1024,
      write(chunk, _encoding, done) {
        chunks.push(chunk);
        setImmediate(done);
      },
    });
    const { session, expectCleanup } = outputSession(stdout);
    const data = "x".repeat(16 * 1024);
    const expected: string[] = [];
    let peak = 0;
    for (let i = 0; i < 500; i++) {
      const record = { i, data };
      expected.push(JSON.stringify({ type: "record.ingest", record }) + "\n");
      const sent = session.emitRecordIngest(record);
      // Sample before awaiting so the write crossing the watermark is counted.
      peak = Math.max(peak, stdout.writableLength);
      await sent;
    }
    await finished(stdout.end(), { cleanup: true });
    expectCleanup();
    expect(chunks).toHaveLength(500);
    expect(Buffer.concat(chunks).equals(Buffer.from(expected.join("")))).toBe(true);
    expect(peak).toBeLessThan(82_000);
  });

  it("adds no temporary listeners when stdout accepts the line", async () => {
    const stdout = new PassThrough();
    const { session, controller, expectCleanup } = outputSession(stdout);
    const added = vi.fn();
    stdout.on("newListener", added);
    const subscribe = vi.spyOn(controller.signal, "addEventListener");
    await session.emitRecordIngest({ text: "one\nline" });
    expect(added).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
    expectCleanup();
    expect(stdout.read().toString()).toBe('{"type":"record.ingest","record":{"text":"one\\nline"}}\n');
    stdout.end();
  });

  it("keeps one drain waiter and preserves order across concurrent sends", async () => {
    const received: number[] = [];
    const stdout = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, done) {
        received.push(JSON.parse(chunk.toString()).record.i);
        setImmediate(done);
      },
    });
    const { session, controller, expectCleanup } = outputSession(stdout);
    const indices = Array.from({ length: 50 }, (_, i) => i);
    const sends = indices.map((i) => session.emitRecordIngest({ i }));
    expect(stdout.listenerCount("drain")).toBe(1);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
    await Promise.all(sends);
    expect(received).toEqual(indices);
    expectCleanup();
    stdout.end();
  });

  it.each(["error", "close", "abort"])("cleans up on %s while waiting for drain", async (event) => {
    const stdout = new PassThrough({ highWaterMark: 1 });
    const { session, controller, expectCleanup } = outputSession(stdout);
    const write = vi.spyOn(stdout, "write");
    const first = session.emitRecordIngest({ i: 1 });
    const queued = session.emitRecordIngest({ i: 2 });
    expect(stdout.listenerCount("drain")).toBe(1);
    const failure = new Error("output interrupted");
    if (event === "abort") controller.abort(failure);
    else stdout.destroy(event === "error" ? failure : undefined);
    for (const sent of [first, queued]) {
      if (event === "close") await expect(sent).rejects.toThrow("stdout closed before drain");
      else await expect(sent).rejects.toBe(failure);
    }
    expect(write).toHaveBeenCalledTimes(1);
    expectCleanup();
    if (event === "abort") expect(stdout.destroyed).toBe(false);
    stdout.destroy();
  });

  it("rejects if stdout finishes without emitting drain or close", async () => {
    const stdout = new Writable({
      highWaterMark: 1,
      emitClose: false,
      write(_chunk, _encoding, done) {
        setImmediate(done);
      },
    });
    const { session, expectCleanup } = outputSession(stdout);
    const sent = session.emitRecordIngest({});
    stdout.end();
    await expect(sent).rejects.toThrow("stdout closed before drain");
    expectCleanup();
  });

  it.each([
    ["destroyed", "stdout is closed"],
    ["closed", "stdout is closed"],
    ["ended", "stdout is closed"],
    ["errored", "output failed"],
    ["aborted", "cancelled"],
  ])("rejects before writing when already %s", async (state, message) => {
    const stdout = new PassThrough();
    const { session, controller, expectCleanup } = outputSession(stdout);
    const write = vi.spyOn(stdout, "write");
    if (state === "errored") {
      const errored = once(stdout, "error");
      stdout.destroy(new Error("output failed"));
      await errored;
    } else if (state === "closed") {
      const closed = once(stdout, "close");
      stdout.destroy();
      await closed;
    } else if (state === "destroyed") {
      stdout.destroy();
    } else if (state === "ended") {
      stdout.end();
    } else {
      controller.abort(new Error("cancelled"));
    }

    await expect(session.emitRecordIngest({})).rejects.toThrow(message);
    expect(write).not.toHaveBeenCalled();
    expectCleanup();
    stdout.destroy();
  });

  const request = { type: "invoke.request", request_id: "r", endpoint_id: "e", command: "test" };

  it("propagates a failed invoke response without attempting an error response", async () => {
    const failure = new Error("broken pipe");
    const stdout = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, done) {
        setImmediate(done, failure);
      },
    });
    const { session, stdin, expectCleanup } = outputSession(stdout);
    const respond = vi.spyOn(session, "respondInvokeResult");
    const write = vi.spyOn(stdout, "write");
    const running = session.serve({ onInvoke: () => ({ ok: true }) });
    stdin.end(JSON.stringify(request) + "\n");
    await expect(running).rejects.toBe(failure);
    expect(respond).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    expectCleanup();
  });

  it("still sends one error response for a handler failure", async () => {
    const stdout = new PassThrough();
    const { session, stdin, expectCleanup } = outputSession(stdout);
    const running = session.serve({
      onInvoke() {
        throw new Error("handler failed");
      },
    });
    stdin.end(JSON.stringify(request) + "\n");
    await running;
    expect(stdout.read().toString()).toBe(
      '{"type":"invoke.result","request_id":"r","ok":false,"error":{"message":"handler failed"}}\n',
    );
    expectCleanup();
    stdout.end();
  });


  it("turns invalid or unserializable invoke replies into ok:false without ending the session", async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const cases: Array<{ name: string; reply: unknown }> = [
      { name: "bigint", reply: { ok: true, payload: { count: 1n } } },
      { name: "circular", reply: { ok: true, payload: circular } },
      {
        name: "throwing-toJSON",
        reply: {
          ok: true,
          payload: {
            toJSON() {
              throw new Error("boom in toJSON");
            },
          },
        },
      },
      { name: "invalid-error-code", reply: { ok: false, error: { code: 429, message: "busy" } } },
      { name: "null-reply", reply: null },
    ];

    for (const tc of cases) {
      const stdout = new PassThrough();
      const { session, stdin, expectCleanup } = outputSession(stdout);
      const running = session.serve({
        onInvoke: async (frame) => {
          if (frame.command === "bad") return tc.reply as never;
          return { ok: true, payload: { handled: tc.name } };
        },
      });
      stdin.end(
        JSON.stringify({
          type: "invoke.request",
          request_id: `req-bad-${tc.name}`,
          endpoint_id: "e",
          command: "bad",
        }) +
          "\n" +
          JSON.stringify({
            type: "invoke.request",
            request_id: `req-ok-${tc.name}`,
            endpoint_id: "e",
            command: "good",
          }) +
          "\n",
      );
      await running;
      const frames = stdout
        .read()
        .toString()
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(frames, tc.name).toHaveLength(2);
      expect(frames[0]).toMatchObject({
        type: "invoke.result",
        request_id: `req-bad-${tc.name}`,
        ok: false,
      });
      expect(frames[1]).toEqual({
        type: "invoke.result",
        request_id: `req-ok-${tc.name}`,
        ok: true,
        payload: { handled: tc.name },
      });
      expectCleanup();
      stdout.end();
    }
  });
});
