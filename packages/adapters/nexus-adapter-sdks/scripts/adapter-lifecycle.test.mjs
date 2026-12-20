// Build the TS SDK and these three adapters, then run node --test on this file.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const cli = (name) => fileURLToPath(new URL(`../../${name}/dist/index.js`, import.meta.url));

test("LinkedIn reports CLI errors and successful help", () => {
  for (const [args, status] of [[[], 1], [["adapter.health", "--connection", "offline"], 1], [["help"], 0]]) {
    const result = spawnSync(process.execPath, [cli("linkedin"), ...args], { env: {}, timeout: 5000 });
    assert.equal(result.status, status, result.stderr.toString());
  }
});

for (const name of ["borden-fedex", "wwex-speedship"]) {
  test(`${name} drains stdout and keeps the passive monitor alive until signalled`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "adapter-lifecycle-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "context.json");
    const label = "x".repeat(512 * 1024);
    writeFileSync(path, JSON.stringify({
      platform: name, connection_id: "offline",
      config: { account_id: "offline", account_label: label, source_contract: "fixture", source_custody_ref: "fixture" },
    }));
    const env = { NEXUS_ADAPTER_CONTEXT_PATH: path };
    const list = spawnSync(process.execPath, [cli(name), "adapter.connections.list"], { env, timeout: 5000 });
    assert.equal(list.status, 0, list.stderr.toString());
    assert.equal(JSON.parse(list.stdout)[0].display_name, label);

    const proc = spawn(process.execPath, [cli(name), "adapter.monitor.start", "--connection", "offline"], {
      env, timeout: 5000, killSignal: "SIGKILL",
    });
    t.after(() => proc.kill("SIGKILL"));
    const closed = once(proc, "close");
    const [output] = await Promise.race([once(proc.stderr, "data"), closed]);
    assert.match(String(output), /monitor starting/);
    await delay(100);
    assert.equal(proc.exitCode, null);
    proc.kill("SIGTERM");
    assert.deepEqual(await closed, [0, null]);
  });
}
