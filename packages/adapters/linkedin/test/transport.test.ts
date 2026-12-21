import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkedinAdapter } from "../src/adapter.js";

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

describe("LinkedIn image post transport", () => {
  const fetchMock = vi.fn<typeof fetch>();
  const timeout = AbortSignal.timeout;

  beforeEach(() => {
    vi.stubEnv("LINKEDIN_ACCESS_TOKEN", "test");
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  it("bounds a stalled API response body without replaying initialization", async () => {
    const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(20));
    fetchMock.mockImplementationOnce(async (_, init) => {
      const signal = init!.signal!;
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{"));
          signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        },
      }));
    });

    await expect(createPost()).rejects.toMatchObject({ name: "TimeoutError" });
    expect(deadline).toHaveBeenCalledWith(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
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
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]![1]?.method).toBe("PUT");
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

    await createPost();
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "PUT", "GET", "POST"]);
    const signals = fetchMock.mock.calls.map(([, init]) => init?.signal);
    expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
    expect(new Set(signals).size).toBe(4);
  });
});
