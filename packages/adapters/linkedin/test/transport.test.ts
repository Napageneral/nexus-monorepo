import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkedinAdapter } from "../src/adapter.js";

const apiLimit = 4 * 1024 * 1024;
const errorLimit = 8 * 1024;
const imageLimit = 16 * 1024 * 1024;

function invoke(method: string, payload: Record<string, unknown>) {
  return linkedinAdapter.operations.methods![method]!(
    {
      runtime: null,
      signal: new AbortController().signal,
      log: console,
      stdout: process.stdout,
      stderr: process.stderr,
    },
    { payload },
  );
}

function createPost(image: { imagePath?: string; imageUrn?: string } = { imagePath: "package.json" }) {
  return invoke("linkedin.posts.create", { organizationUrn: "123", commentary: "test", ...image });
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

describe("LinkedIn transport", () => {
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

  const organizationUrn = "urn:li:organization:123";
  const postUrn = "urn:li:share:123";
  const paging = { start: 5, count: 2, total: 10 };
  const pages = [
    {
      method: "linkedin.posts.list",
      payload: { organizationUrn },
      request: "GET /rest/posts",
      idField: "postUrn",
    },
    {
      method: "linkedin.comments.list",
      payload: { postUrn },
      request: "GET /rest/socialActions/urn%3Ali%3Ashare%3A123/comments",
      idField: "commentUrn",
    },
  ];
  const organizations = {
    method: "linkedin.organizations.list",
    payload: {},
    request: "GET /rest/organizationAcls",
  };

  describe.each([...pages, organizations])("$method", ({ method, payload, request }) => {
    it.each([{}, { elements: null }, { elements: {} }, { elements: "invalid" }])(
      "rejects a missing or non-array elements field in %j",
      async (data) => {
        fetchMock.mockResolvedValueOnce(Response.json(data));
        await expect(invoke(method, payload)).rejects.toThrow("elements must be an array");
        expect(requests()).toEqual([request]);
      },
    );

    it.for([null, "invalid", 42, false, []])("rejects a mixed page containing %j before enrichment", async (bad) => {
      const first = { id: "ok", organizationTarget: organizationUrn };
      fetchMock.mockResolvedValueOnce(Response.json({ elements: [first, bad] }));
      await expect(invoke(method, payload)).rejects.toThrow("elements[1] must be an object");
      expect(requests()).toEqual([request]);
    });

    it("accepts an explicit empty array without further requests", async () => {
      const raw = { elements: [], paging };
      fetchMock.mockResolvedValueOnce(Response.json(raw));
      await expect(invoke(method, payload)).resolves.toEqual(
        method === organizations.method ? { organizations: [] } : { ...payload, elements: [], paging, raw },
      );
      expect(requests()).toEqual([request]);
    });
  });

  it.each(pages)("preserves $method order, optional fields, paging and raw data", async ({
    method, payload, request, idField,
  }) => {
    const elements = [{ id: "z", extra: true }, {}, { id: "a" }];
    const raw = { elements, paging, extra: "page" };
    fetchMock.mockResolvedValueOnce(Response.json(raw));
    await expect(invoke(method, payload)).resolves.toMatchObject({
      ...payload,
      paging,
      raw,
      elements: elements.map((row) => ({ [idField]: row.id ?? null, raw: row })),
    });
    expect(requests()).toEqual([request]);
  });

  it("enriches valid ACLs in their original order and preserves both raw records", async () => {
    const first = { organizationTarget: organizationUrn };
    const second = { organization: "urn:li:organization:42", role: "ADMINISTRATOR" };
    const results = { "42": { localizedName: "A" }, "123": { localizedName: "Z" } };
    fetchMock
      .mockResolvedValueOnce(Response.json({ elements: [first, second] }))
      .mockResolvedValueOnce(Response.json({ results }));
    await expect(invoke(organizations.method, {})).resolves.toMatchObject({
      organizations: [
        { organizationId: "123", localizedName: "Z", raw: { acl: first, organization: results["123"] } },
        { organizationId: "42", localizedName: "A", raw: { acl: second, organization: results["42"] } },
      ],
    });
    expect(requests()).toEqual([organizations.request, "GET /rest/organizations"]);
  });

  describe("linkedin.posts.get", () => {
    const request = "GET /rest/posts/urn%3Ali%3Ashare%3A123";
    const otherUrn = "urn:li:share:456";

    it.each([
      "",
      "<html>secret</html>",
      "null",
      "42",
      "[]",
      "{}",
      JSON.stringify({ commentary: "secret" }),
      JSON.stringify({ id: " " }),
      JSON.stringify({ $URN: "" }),
      JSON.stringify({ id: otherUrn }),
      JSON.stringify({ $URN: otherUrn }),
      JSON.stringify({ id: postUrn, $URN: otherUrn }),
      JSON.stringify({ id: otherUrn, $URN: postUrn }),
      JSON.stringify({ id: postUrn, $URN: null }),
      JSON.stringify({ id: " ", $URN: postUrn }),
    ])("rejects %j without disclosing the body or retrying", async (body) => {
      fetchMock.mockResolvedValueOnce(new Response(body));
      await expect(invoke("linkedin.posts.get", { postUrn })).rejects.toMatchObject({
        message: "LinkedIn post response does not identify the requested post",
      });
      expect(requests()).toEqual([request]);
    });

    it.each([{ id: postUrn }, { $URN: postUrn }, { id: postUrn, $URN: postUrn }])(
      "reads a single post identified by %j without an elements field",
      async (identity) => {
        const raw = { ...identity, commentary: "hello" };
        fetchMock.mockResolvedValueOnce(Response.json(raw));
        await expect(invoke("linkedin.posts.get", { postUrn })).resolves.toMatchObject({
          postUrn, post: { postUrn, commentary: "hello", raw }, raw,
        });
        expect(requests()).toEqual([request]);
      },
    );
  });

  describe("local images", () => {
    let directory: string;
    let imagePath: string;

    beforeEach(async () => {
      directory = await fs.mkdtemp(path.join(tmpdir(), "linkedin-images-"));
      imagePath = path.join(directory, "image.png");
      return () => fs.rm(directory, { recursive: true, force: true });
    });

    it("uploads identical bytes once at exactly 16 MiB", async () => {
      const bytes = Buffer.alloc(imageLimit, Buffer.from([0, 128, 255]));
      await fs.writeFile(imagePath, bytes);
      throughPublish(new Response(null, { status: 201 }));

      await createPost({ imagePath });
      expect(requests()).toEqual([initialize, upload, poll, publish]);
      const body = fetchMock.mock.calls[1]![1]!.body;
      expect(Buffer.isBuffer(body) && bytes.equals(body)).toBe(true);
    });

    it("rejects a file one byte over the limit before initialization", async () => {
      await fs.writeFile(imagePath, "");
      await fs.truncate(imagePath, imageLimit + 1);

      await expect(createPost({ imagePath })).rejects.toThrow(/exceeds 16777216 bytes/);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("detects growth past the limit after stat on the same descriptor", async () => {
      await fs.writeFile(imagePath, "");
      await fs.truncate(imagePath, imageLimit);
      const file = await fs.open(imagePath, "r");
      const open = vi.spyOn(fs, "open").mockResolvedValueOnce(file);
      const stat = file.stat.bind(file);
      vi.spyOn(file, "stat").mockImplementationOnce(async () => {
        const snapshot = await stat();
        await fs.appendFile(imagePath, "!");
        return snapshot;
      });

      await expect(createPost({ imagePath })).rejects.toThrow(/size changed/);
      expect(open).toHaveBeenCalledTimes(1);
      expect(file.fd).toBe(-1);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("rejects directories before initialization", async () => {
      await expect(createPost({ imagePath: directory })).rejects.toThrow(/regular file/);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("opens nonblocking and rejects devices before initialization", async () => {
      const open = vi.spyOn(fs, "open");
      await expect(createPost({ imagePath: "/dev/null" })).rejects.toThrow(/regular file/);
      const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
      expect(open).toHaveBeenCalledWith("/dev/null", O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("rejects a final symlink to a regular file before initialization", async () => {
      await fs.symlink(path.resolve("package.json"), imagePath);
      await expect(createPost({ imagePath })).rejects.toMatchObject({ code: "ELOOP" });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("closes the descriptor on a read error before initialization", async () => {
      await fs.writeFile(imagePath, "image");
      const file = await fs.open(imagePath, "r");
      vi.spyOn(fs, "open").mockResolvedValueOnce(file);
      vi.spyOn(file, "read").mockRejectedValueOnce(new Error("read failed"));

      await expect(createPost({ imagePath })).rejects.toThrow("read failed");
      expect(file.fd).toBe(-1);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("publishes a supplied image URN without opening the supplied path", async () => {
    const open = vi.spyOn(fs, "open");
    const imageUrn = "urn:li:image:existing";
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 201 }));

    await expect(createPost({ imageUrn, imagePath: "missing.png" })).resolves.toMatchObject({
      payload: { content: { media: { id: imageUrn } } },
    });
    expect(open).not.toHaveBeenCalled();
    expect(requests()).toEqual([publish]);
  });

  it("publishes commentary alone without initializing an image", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 201 }));
    const result = await createPost({});
    expect(result).toMatchObject({ payload: { commentary: "test" } });
    expect(result).not.toHaveProperty("payload.content");
    expect(requests()).toEqual([publish]);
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
