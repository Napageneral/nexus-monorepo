import { on } from "node:events";
import { Readable } from "node:stream";

export function writeJSONLine(stdout: NodeJS.WriteStream, payload: unknown): void {
  stdout.write(`${JSON.stringify(payload)}\n`);
}

export function serializeJSONLine(payload: unknown): string {
  return `${JSON.stringify(payload)}\n`;
}

export function createAsyncJSONLineWriter(stdout: NodeJS.WriteStream, signal?: AbortSignal) {
  let pending: Promise<void> | undefined;

  function write(line: string) {
    signal?.throwIfAborted();
    if (stdout.errored) throw stdout.errored;
    if (stdout.destroyed || stdout.closed || stdout.writableEnded) {
      throw new Error("stdout is closed");
    }
    if (stdout.write(line) === false) return waitForDrain(stdout, signal);
  }

  function writeLine(line: string) {
    // Concurrent sends queue behind the accepted write with just one drain listener.
    const result = pending ? pending.then(() => write(line)) : write(line);
    if (!result) return;
    const tail = result.finally(() => {
      if (pending === tail) pending = undefined;
    });
    pending = tail;
    return tail;
  }

  const writer = (payload: unknown) => writeLine(serializeJSONLine(payload));
  writer.writeLine = writeLine;
  return writer;
}

function waitForDrain(stdout: NodeJS.WriteStream, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    function cleanup() {
      stdout.off("drain", onDrain);
      stdout.off("error", onError);
      stdout.off("close", onClose);
      stdout.off("finish", onClose);
      signal?.removeEventListener("abort", onAbort);
    }
    function onDrain() {
      cleanup();
      resolve();
    }
    function onError(error: unknown) {
      cleanup();
      reject(error);
    }
    function onClose() {
      onError(stdout.errored ?? new Error("stdout closed before drain"));
    }
    function onAbort() {
      onError(signal?.reason);
    }
    stdout.on("drain", onDrain);
    stdout.on("error", onError);
    stdout.on("close", onClose);
    stdout.on("finish", onClose);
    signal?.addEventListener("abort", onAbort);
    if (signal?.aborted) onAbort();
  });
}

const MAX_FRAME_BYTES = 4 * 1024 * 1024;

function parseFrame(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    // V8's SyntaxError can include fragments of the input.
    throw new SyntaxError("Invalid JSON in adapter input frame");
  }
}

export async function* readJSONLines(
  stream: NodeJS.ReadableStream,
  signal?: AbortSignal,
): AsyncIterable<unknown> {
  if (signal?.aborted) return;
  let frame = Buffer.allocUnsafe(4096);
  let size = 0;
  let pendingCR = false;

  function append(part: Buffer | string) {
    const next = size + Buffer.byteLength(part);
    if (next > MAX_FRAME_BYTES) throw new Error("Adapter input frame exceeds 4 MiB");
    if (next > frame.length) {
      const grown = Buffer.allocUnsafe(Math.min(MAX_FRAME_BYTES, Math.max(next, frame.length * 2)));
      frame.copy(grown, 0, 0, size);
      frame = grown;
    }
    if (typeof part === "string") frame.write(part, size);
    else frame.set(part, size);
    size = next;
  }

  function takeLine() {
    const line = frame.toString("utf8", 0, size).trim();
    size = 0;
    return line;
  }

  // Bound read-ahead while a handler runs. Unlike stream iteration, leaving
  // this event iterator detaches the listeners without destroying stdin.
  const chunks = on(stream, "data", { signal, close: ["end", "close"], highWaterMark: 1 });
  try {
    stream.resume();
    for await (const [chunk] of chunks) {
      let start = 0;
      while (start < chunk.length) {
        if (signal?.aborted) return;
        // Look no further than the remaining payload and a possible CRLF.
        const stop = start + MAX_FRAME_BYTES - size + 2;
        const window: string | Buffer =
          typeof chunk === "string" ? chunk.slice(start, stop) : chunk.subarray(start, stop);
        const newline = window.indexOf("\n");
        const end = newline < 0 ? window.length : newline;
        // A trailing CR counts as payload unless the next byte is LF.
        if (pendingCR && end > 0) append("\r");
        const hasCR =
          typeof window === "string" ? window[end - 1] === "\r" : window[end - 1] === 13;
        const length = hasCR ? end - 1 : end;
        append(typeof window === "string" ? window.slice(0, length) : window.subarray(0, length));
        pendingCR = hasCR && newline < 0;
        if (newline < 0) break;
        start += newline + 1;
        const line = takeLine();
        if (line) yield parseFrame(line);
      }
    }
    if (signal?.aborted || (stream instanceof Readable && !stream.readableEnded)) return;
    if (pendingCR) append("\r");
    const line = takeLine();
    if (line) yield parseFrame(line);
  } catch (error) {
    if (!signal?.aborted) throw error;
  } finally {
    stream.pause();
  }
}
