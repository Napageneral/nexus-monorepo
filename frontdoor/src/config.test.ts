import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadConfig } from "./config.js";

let dir: string;
let configPath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "frontdoor-config-"));
  configPath = join(dir, "config.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function read(fields = {}, env = {}) {
  writeFileSync(configPath, JSON.stringify({
    runtimeToken: { secret: "test-only" },
    autoProvision: { enabled: true },
    ...fields,
  }));
  return loadConfig({ FRONTDOOR_CONFIG_PATH: configPath, ...env });
}

it("keeps defaults, blank overrides, explicit precedence and HSTS zero", () => {
  expect(read()).toMatchObject({ port: 4789, sessionTtlSeconds: 604800 });
  expect(read({ port: " 8080 " }, { FRONTDOOR_PORT: " " }).port).toBe(8080);
  expect(read({ port: -1 }, {
    FRONTDOOR_PORT: "65535", FRONTDOOR_SESSION_TTL_SECONDS: "60",
    FRONTDOOR_SECURITY_HSTS_MAX_AGE_SECONDS: "0",
  })).toMatchObject({ port: 65535, sessionTtlSeconds: 60, hstsMaxAgeSeconds: 0 });
});

it.each(["-1", "0", "1.5", "65536", "80oops", "Infinity"])("rejects invalid port %s", (port) => {
  expect(() => read({ port })).toThrow(/port/i);
  expect(() => read({}, { FRONTDOOR_PORT: port })).toThrow(/FRONTDOOR_PORT/);
});

it.each([
  ["FRONTDOOR_SESSION_TTL_SECONDS", "-1"],
  ["FRONTDOOR_RUNTIME_TOKEN_TTL_SECONDS", "0"],
  ["FRONTDOOR_RUNTIME_REFRESH_TTL_SECONDS", "ten"],
  ["FRONTDOOR_AUTOPROVISION_COMMAND_TIMEOUT_MS", "2147483648"],
  ["FRONTDOOR_RUNTIME_TOKEN_SECRETS_JSON", "{broken"],
])("names the invalid override %s", (key, value) => {
  expect(() => read({}, { [key]: value })).toThrow(key);
});

it.each(["null", "[]", "42", "{invalid"])("rejects non-object config %s with its path", (text) => {
  writeFileSync(configPath, text);
  expect(() => loadConfig({ FRONTDOOR_CONFIG_PATH: configPath })).toThrow(configPath);
});

it.each(["src/index.ts", "scripts/publish-app-release.ts", "scripts/publish-adapter-release.ts"])(
  "%s reports a single actionable configuration error and exits unsuccessfully",
  (entry) => {
    writeFileSync(configPath, '{"private-value":');
    const result = spawnSync(process.execPath, [
      "--import", "tsx", entry, "--package-root", dir, "--tarball", join(dir, "test.tar.gz"),
    ], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      env: { FRONTDOOR_CONFIG_PATH: configPath, NODE_NO_WARNINGS: "1" },
      encoding: "utf8", timeout: 10000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr.trim().split("\n")).toHaveLength(1);
    expect(result.stderr).toContain(configPath);
    expect(result.stderr).not.toContain("private-value");
  }, 15000,
);

it.each(["app", "adapter"])("rejects broken %s manifests and accepts valid ones", (type) => {
  const manifest = join(dir, `${type}.nexus.json`);
  const tarball = join(dir, "test.tar.gz");
  writeFileSync(tarball, "fixture");
  function publish() {
    return spawnSync(process.execPath, [
      "--import", "tsx", `scripts/publish-${type}-release.ts`,
      "--package-root", dir, "--tarball", tarball, "--frontdoor-db", join(dir, "test.db"),
    ], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      env: { NODE_NO_WARNINGS: "1" }, encoding: "utf8", timeout: 10000,
    });
  }
  for (const text of ["{", "null"]) {
    writeFileSync(manifest, text);
    const failed = publish();
    expect(failed.status).toBe(1);
    expect(failed.stderr.trim().split("\n")).toHaveLength(1);
    expect(failed.stderr).toContain(manifest);
  }
  writeFileSync(manifest, JSON.stringify({ id: "fixture", version: "1.0.0", displayName: "Fixture" }));
  const success = publish();
  expect(success.status, success.stderr).toBe(0);
  expect(JSON.parse(success.stdout)).toMatchObject({ ok: true, package_id: "fixture" });
}, 30000);

it("validates file limits and keeps the provisioner timeout floor", () => {
  expect(() => read({ session: { ttlSeconds: -1 } })).toThrow("FRONTDOOR_SESSION_TTL_SECONDS");
  expect(() => read({ runtimeToken: { secret: "test-only", refreshTtlSeconds: false } }))
    .toThrow("FRONTDOOR_RUNTIME_REFRESH_TTL_SECONDS");
  expect(read({}, { FRONTDOOR_AUTOPROVISION_COMMAND_TIMEOUT_MS: "1" }).autoProvision.commandTimeoutMs)
    .toBe(5000);
});
