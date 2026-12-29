import readline from "node:readline";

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

export async function* readJSONLines(
  stream: NodeJS.ReadableStream,
  signal?: AbortSignal,
): AsyncIterable<unknown> {
  if (signal?.aborted) return;
  const rl = readline.createInterface({
    input: stream,
    crlfDelay: Number.POSITIVE_INFINITY,
    signal,
  });

  try {
    for await (const line of rl) {
      if (signal?.aborted) return;
      const trimmed = line.trim();
      if (trimmed) yield JSON.parse(trimmed) as unknown;
    }
  } finally {
    rl.close();
  }
}
