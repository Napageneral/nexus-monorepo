import type { DeliveryError } from "./protocol.js";

type ChunkingResult = {
  success: boolean;
  message_ids: string[];
  chunks_sent: number;
  total_chars?: number;
  error?: DeliveryError;
};

// chunkText mirrors the Go SDK chunking behavior:
// 1) paragraph breaks, 2) line breaks, 3) sentence ends, 4) word boundaries, 5) hard cut.
//
// Additionally, it preserves fenced code blocks:
// - never splits *inside* a fenced block if avoidable
// - if a single fenced block exceeds the limit, it is split by closing and reopening the fence
export function chunkText(text: string, limit: number): string[] {
  if (!text) {
    return [];
  }
  if (limit <= 0 || text.length <= limit) {
    return [text];
  }

  const lines = (value: string) => value.split(/(?<=\n)/u);
  const chunks: string[] = [];
  let current = "";

  const push = (chunk: string) => {
    const out = chunk.replace(/[ ]+$/u, "");
    if (out) {
      chunks.push(out);
    }
  };
  const pushCurrent = () => {
    push(current);
    current = "";
  };

  const appendText = (segment: string) => {
    let remaining = segment;
    while (remaining.length > 0) {
      const available = limit - current.length;
      if (available <= 0) {
        pushCurrent();
        continue;
      }
      if (remaining.length <= available) {
        current += remaining;
        return;
      }

      const splitAt = findSplitPoint(remaining, available);
      const piece = remaining.slice(0, splitAt).replace(/[ ]+$/u, "");
      if (piece) {
        current += piece;
        pushCurrent();
      }
      remaining = remaining.slice(splitAt).replace(/^[ ]+/u, "");
    }
  };

  const appendFence = (open: string, body: string, close: string) => {
    const size = open.length + body.length + close.length;
    if (size <= limit) {
      if (current.length + size > limit) {
        pushCurrent();
      }
      current += open + body + close;
      return;
    }

    // Large fences get emitted as their own standalone chunks.
    pushCurrent();
    const maxBody = limit - (open.length + close.length);
    if (maxBody <= 0) {
      push(open + body + close);
      return;
    }

    let buffer = "";
    const flush = () => {
      if (buffer) {
        push(open + buffer + close);
        buffer = "";
      }
    };
    for (let line of lines(body)) {
      if (buffer.length + line.length > maxBody) {
        flush();
      }
      if (line.length > maxBody) {
        while (line) {
          push(open + line.slice(0, maxBody) + close);
          line = line.slice(maxBody);
        }
      } else {
        buffer += line;
      }
    }
    flush();
  };

  let fence: { delimiter: string; open: string } | undefined;
  let pending = "";
  for (const line of lines(text)) {
    const delimiter = /^[ \t]*(`{3,}|~{3,})/u.exec(line)?.[1];
    if (delimiter && !fence) {
      appendText(pending);
      fence = { delimiter, open: line };
    } else if (fence && delimiter?.startsWith(fence.delimiter)) {
      appendFence(fence.open, pending, line);
      fence = undefined;
    } else {
      pending += line;
      continue;
    }
    pending = "";
  }
  if (fence) {
    // Unclosed fence: close it so chunking doesn't corrupt markdown for the rest of the message.
    appendFence(fence.open, pending, fence.delimiter + "\n");
  } else {
    appendText(pending);
  }
  pushCurrent();
  return chunks;
}

function findSplitPoint(text: string, limit: number): number {
  if (limit >= text.length) {
    return text.length;
  }

  const boundary = (percent: number, separator: string) => {
    const start = Math.max(0, Math.floor((limit * percent) / 100));
    const index = text.slice(start, limit).lastIndexOf(separator);
    return index === -1 ? -1 : start + index + separator.length;
  };
  const paragraph = boundary(70, "\n\n");
  if (paragraph !== -1) {
    return paragraph;
  }
  const line = boundary(60, "\n");
  if (line !== -1) {
    return line;
  }

  // 3) Sentence end in last 50%.
  const searchStart = Math.max(0, Math.floor((limit * 50) / 100));
  for (let i = limit - 1; i >= searchStart; i--) {
    const ch = text[i];
    if (ch === "." || ch === "!" || ch === "?") {
      const next = text[i + 1];
      if (next === undefined || /\s/u.test(next)) {
        return i + 1;
      }
    }
  }

  // 4) Word boundary in last 20%.
  const word = boundary(80, " ");
  if (word !== -1) {
    return word;
  }

  // 5) Hard cut.
  return limit;
}

export function sendWithChunking(
  text: string,
  charLimit: number,
  sendFn: (chunk: string) => Promise<string> | string,
): Promise<ChunkingResult> {
  const totalChars = text ? text.length : 0;
  const chunks = chunkText(text, charLimit);
  if (chunks.length === 0) {
    return Promise.resolve({
      success: false,
      message_ids: [],
      chunks_sent: 0,
      total_chars: totalChars,
      error: {
        type: "content_rejected",
        message: "empty message",
        retry: false,
      },
    });
  }

  const messageIds: string[] = [];
  return (async () => {
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      try {
        const id = await sendFn(chunk);
        messageIds.push(id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          success: false,
          message_ids: messageIds,
          chunks_sent: i,
          total_chars: totalChars,
          error: {
            type: "network",
            message: msg,
            retry: true,
          },
        };
      }
    }

    return {
      success: true,
      message_ids: messageIds,
      chunks_sent: chunks.length,
      total_chars: totalChars,
    };
  })();
}
