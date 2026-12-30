import assert from "node:assert/strict";
import {
  appendFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFlexportClient, FlexportError, readFlexportConfig } from "../src/client.ts";
import { FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, startFakeFlexport } from "../testdata/fake-flexport.mjs";

async function cachedDocument(bytes?: Buffer) {
  const dir = mkdtempSync(join(tmpdir(), "flexport-custody-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const fake = await startFakeFlexport();
  onTestFinished(() => fake.close());
  if (bytes) fake.fixtures.document_files.D1.bytes = bytes;
  const client = (limit?: number) => createFlexportClient({
    connectionId: "custody-test",
    clientId: FAKE_CLIENT_ID,
    clientSecret: FAKE_CLIENT_SECRET,
    stateDir: dir,
    config: readFlexportConfig({ base_url: fake.url, max_document_bytes: limit }),
  });
  // Leave out the declared size so only the indexed byte count can enforce a lower cap.
  const document = { id: "D1" };
  const first = await client().documentIntoCustody(document);
  assert.ok("stored" in first);
  return { client, document, fake, first, path: first.stored.local_path };
}

test("lowering the cap withholds the path and restoring it reuses the original bytes", async () => {
  const { client, document, fake, first } = await cachedDocument();
  const { size } = first.stored;
  assert.deepEqual(await client(size - 1).documentIntoCustody(document), { skipped: "too_large" });
  assert.equal(fake.downloads.D1, 1);
  assert.deepEqual(await client(size).documentIntoCustody(document), first);
  assert.equal(fake.downloads.D1, 1);
});

test("same-size corruption fails both indexed reuse and reuse by a second document with the same digest", async () => {
  const bytes = Buffer.alloc(128 * 1024, 1);
  const { client, document, fake, path } = await cachedDocument(bytes);
  const damaged = Buffer.from(bytes);
  damaged[damaged.length - 1] = 0;
  writeFileSync(path, damaged);
  await assert.rejects(client().documentIntoCustody(document), /custody digest mismatch/);
  assert.equal(fake.downloads.D1, 1);

  fake.fixtures.document_files.D2 = fake.fixtures.document_files.D1;
  await assert.rejects(client().documentIntoCustody({ id: "D2" }), /custody digest mismatch/);
  assert.equal(fake.downloads.D2, 1);
});

const mutations = {
  growth: (path: string) => appendFileSync(path, "x"),
  truncation: (path: string) => truncateSync(path, 1),
  directory: (path: string) => {
    unlinkSync(path);
    mkdirSync(path);
  },
  symlink: (path: string) => {
    renameSync(path, path + ".original");
    symlinkSync(path + ".original", path);
  },
  "hard link": (path: string) => linkSync(path, path + ".link"),
};

for (const [name, mutate] of Object.entries(mutations)) {
  test(`rejects cached document after ${name} without downloading again`, async () => {
    const { client, document, fake, path } = await cachedDocument();
    mutate(path);
    await assert.rejects(client().documentIntoCustody(document), FlexportError);
    assert.equal(fake.downloads.D1, 1);
  });
}

test("a missing digest file can still be downloaded and verified again", async () => {
  const { client, document, fake, first, path } = await cachedDocument();
  unlinkSync(path);
  assert.deepEqual(await client().documentIntoCustody(document), first);
  assert.equal(fake.downloads.D1, 2);
});
