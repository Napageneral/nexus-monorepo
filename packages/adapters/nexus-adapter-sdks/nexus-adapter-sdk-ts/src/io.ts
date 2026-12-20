import readline from "node:readline";

export function writeJSONLine(stdout: NodeJS.WriteStream, payload: unknown): void {
  stdout.write(`${JSON.stringify(payload)}\n`);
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
