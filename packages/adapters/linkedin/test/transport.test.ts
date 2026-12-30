import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkedinAdapter } from "../src/adapter.js";

const apiLimit = 4 * 1024 * 1024;
const errorLimit = 8 * 1024;

function createPost() {
  return linkedinAdapter.operations.methods!["linkedin.posts.create"]!(
    {
      runtime: null,
      signal: new AbortController().signal,
      log: console,
      stdout: process.stdout,
      stderr: process.stderr,
    },
    { payload: { organizationUrn: "123", imagePath: "package.json", commentary: "test" } },
  );
}

function initialization() {
  return Response.json({
    value: { image: "urn:li:image:123", uploadUrl: "https://upload.invalid/image" },
  });
}

function openBody(...chunks: Uint8Array[]) {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
    },
    cancel,
  });
  return { body, cancel };
}

function stalledResponse(signal: AbortSignal, status: number) {
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from("{"));
      signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
    },
  }), { status });
}

describe("LinkedIn image post transport", () => {
  const fetchMock = vi.fn<typeof fetch>();
  const timeout = AbortSignal.timeout;

  function throughPublish(response: Response) {
    fetchMock
      .mockResolvedValueOnce(initialization())
      .mockResolvedValueOnce(new Response(null))
      .mockResolvedValueOnce(Response.json({ status: "AVAILABLE" }))
      .mockResolvedValueOnce(response);
  }

  function requests() {
    return fetchMock.mock.calls.map(([url, init]) => `${init?.method} ${new URL(String(url)).pathname}`);
  }

  const initialize = "POST /rest/images";
  const upload = "PUT /image";
  const poll = "GET /rest/images/urn%3Ali%3Aimage%3A123";
  const publish = "POST /rest/posts";

  beforeEach(() => {
    vi.stubEnv("LINKEDIN_ACCESS_TOKEN", "test");
    vi.stubEnv("NEXUS_LINKEDIN_API_BASE", "https://linkedin.invalid/rest");
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  it("accepts exactly 4 MiB and decodes split UTF-8 on readback using the 201 header alone", async () => {
    const postUrn = "urn:li:share:123";
    throughPublish(new Response(null, { status: 201, headers: { "x-restli-id": postUrn } }));
    const json = Buffer.from(JSON.stringify({ commentary: "🌙" }));
    const split = json.indexOf("🌙") + 2;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.alloc(apiLimit - json.length, 32));
        controller.enqueue(json.subarray(0, split));
        controller.enqueue(json.subarray(split));
        controller.close();
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(body, { headers: { "Content-Length": String(apiLimit) } }));

    await expect(createPost()).resolves.toMatchObject({ postUrn, post: { commentary: "🌙" } });
    expect(requests()).toEqual([initialize, upload, poll, publish, "GET /rest/posts/urn%3Ali%3Ashare%3A123"]);
  });

  it("cancels an oversized declared API body before reading it", async () => {
    const pull = vi.fn();
    const cancel = vi.fn();
    const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
    fetchMock.mockResolvedValueOnce(new Response(body, { headers: { "Content-Length": String(apiLimit + 1) } }));

    await expect(createPost()).rejects.toThrow(/exceeds 4194304 bytes/);
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(requests()).toEqual([initialize]);
  });

  it.each([undefined, "12"])("cancels streamed API overflow with Content-Length %s", async (length) => {
    // One byte over the cap, even though the decoded string is shorter.
    const { body, cancel } = openBody(Buffer.alloc(apiLimit - 3, 32), Buffer.from("🌙"));
    const headers = length ? { "Content-Length": length } : undefined;
    fetchMock.mockResolvedValueOnce(new Response(body, { headers }));

    await expect(createPost()).rejects.toThrow(/exceeds 4194304 bytes/);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(requests()).toEqual([initialize]);
  });

  it("does not display free-form PUT diagnostics or a nonnumeric service code", async () => {
    fetchMock.mockResolvedValueOnce(initialization()).mockResolvedValueOnce(Response.json(
      { serviceErrorCode: "secret", message: "signed URL", error: "private" },
      { status: 400 },
    ));

    await expect(createPost()).rejects.toMatchObject({ message: "LinkedIn image upload failed with HTTP 400" });
    expect(requests()).toEqual([initialize, upload]);
  });

  it("keeps only a numeric service code from exactly 8 KiB of error diagnostics", async () => {
    const json = JSON.stringify({ serviceErrorCode: 42, message: "Bearer secret\nprivate", error: "sensitive" });
    fetchMock.mockResolvedValueOnce(new Response(json.padEnd(errorLimit), { status: 403 }));

    await expect(createPost()).rejects.toMatchObject({
      message: "POST /images failed with HTTP 403 (serviceErrorCode 42)",
    });
    expect(requests()).toEqual([initialize]);
  });

  it("cancels a huge failed PUT without echoing its body, retrying or publishing", async () => {
    const { body, cancel } = openBody(Buffer.from("signed URL secret"), Buffer.alloc(1024 * 1024, 65));
    fetchMock.mockResolvedValueOnce(initialization()).mockResolvedValueOnce(new Response(body, { status: 502 }));

    await expect(createPost()).rejects.toMatchObject({ message: "LinkedIn image upload failed with HTTP 502" });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(requests()).toEqual([initialize, upload]);
  });

  it("bounds failed publish diagnostics at 8 KiB without replaying any writes", async () => {
    const { body, cancel } = openBody(Buffer.alloc(errorLimit, 65), Buffer.from("!"));
    throughPublish(new Response(body, { status: 429 }));

    await expect(createPost()).rejects.toMatchObject({ message: "POST /posts failed with HTTP 429" });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(requests()).toEqual([initialize, upload, poll, publish]);
  });

  it("discards an unused successful publish body and retains its post ID", async () => {
    const { body, cancel } = openBody();
    const postUrn = "urn:li:share:123";
    throughPublish(new Response(body, {
      status: 201,
      headers: { "X-RestLi-Id": postUrn, "Content-Length": String(apiLimit + 1) },
    }));
    // Exponential notation is not a valid Content-Length.
    fetchMock.mockResolvedValueOnce(Response.json({ id: postUrn }, { headers: { "Content-Length": "5e6" } }));

    await expect(createPost()).resolves.toMatchObject({ postUrn, post: { postUrn } });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(requests()).toEqual([initialize, upload, poll, publish, "GET /rest/posts/urn%3Ali%3Ashare%3A123"]);
  });

  it("bounds a stalled API response body without replaying initialization", async () => {
    const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(20));
    fetchMock.mockImplementationOnce(async (_, init) => stalledResponse(init!.signal!, 200));

    await expect(createPost()).rejects.toMatchObject({ name: "TimeoutError" });
    expect(deadline).toHaveBeenCalledWith(30_000);
    expect(requests()).toEqual([initialize]);
  });

  it("keeps the PUT deadline through error body EOF", async () => {
    const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(20));
    fetchMock.mockResolvedValueOnce(initialization()).mockImplementationOnce(async (_, init) =>
      stalledResponse(init!.signal!, 503),
    );

    await expect(createPost()).rejects.toMatchObject({
      name: "TimeoutError",
      message: expect.stringContaining("HTTP 503"),
    });
    expect(deadline).toHaveBeenNthCalledWith(2, 120_000);
    expect(requests()).toEqual([initialize, upload]);
  });

  it("expires a stalled PUT without retrying or publishing", async () => {
    const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(20));
    fetchMock.mockResolvedValueOnce(initialization()).mockImplementationOnce((_, init) =>
      new Promise((_, reject) => {
        const signal = init!.signal!;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    );

    await expect(createPost()).rejects.toMatchObject({ name: "TimeoutError" });
    expect(deadline).toHaveBeenNthCalledWith(2, 120_000);
    expect(requests()).toEqual([initialize, upload]);
  });

  it("cancels the unused successful PUT body once before polling and publishing", async () => {
    const cancel = vi.fn();
    fetchMock
      .mockResolvedValueOnce(initialization())
      .mockResolvedValueOnce(new Response(new ReadableStream({ cancel })))
      .mockImplementationOnce(async () => {
        expect(cancel).toHaveBeenCalledTimes(1);
        return Response.json({ status: "AVAILABLE" });
      })
      .mockResolvedValueOnce(new Response(null, { status: 201 }));

    await expect(createPost()).resolves.toMatchObject({ payload: { commentary: "test" } });
    expect(requests()).toEqual([initialize, upload, poll, publish]);
    const signals = fetchMock.mock.calls.map(([, init]) => init?.signal);
    expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
    expect(new Set(signals).size).toBe(4);
  });
});
