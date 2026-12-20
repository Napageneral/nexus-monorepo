#!/usr/bin/env -S node --import tsx
/**
 * Standalone test: Spike service start + dispatch (Rung 11)
 *
 * Validates:
 * 1. App discovery finds the Spike app
 * 2. isServiceRouted() correctly identifies it
 * 3. ServiceManager spawns the spike-engine stub binary
 * 4. Health check passes (port allocation, binary starts)
 * 5. Service dispatch handlers are constructed
 * 6. Method calls are dispatched to the service and responses come back
 * 7. Graceful shutdown works
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverApps } from "../../../nex/src/runtime/domains/apps/discovery.js";
import type { NexAppManifest } from "../../../nex/src/runtime/domains/apps/manifest.js";
import { AppRegistry } from "../../../nex/src/runtime/domains/apps/registry.js";
import {
  buildServiceDispatchHandlers,
  isServiceRouted,
} from "../../../nex/src/runtime/domains/apps/service-dispatch.js";
import { ServiceManager } from "../../../nex/src/runtime/domains/apps/service-manager.js";

// Point this at the Rung 11 stub fixture, which exposes the legacy Spike methods.
const appsDir = process.argv[2];
if (!appsDir) throw new Error("Usage: test-spike-service.ts <stub-apps-directory>");

async function main() {
  console.log("=== Rung 11: Spike Service Start + Dispatch ===\n");

  // Step 1: Discover apps
  console.log("Step 1: Discovering apps...");
  const apps = discoverApps(appsDir);
  const spikeApp = apps.find((a) => a.manifest.id === "spike");
  if (!spikeApp) {
    console.error("FAIL: spike app not found in discovered apps");
    console.error("  Found:", apps.map((a) => a.manifest.id).join(", "));
    process.exit(1);
  }
  console.log(`  ✓ Found spike app at ${spikeApp.packageDir}`);

  // Step 2: Verify it's service-routed
  console.log("\nStep 2: Checking service routing...");
  const serviceRouted = isServiceRouted(spikeApp.manifest);
  if (!serviceRouted) {
    console.error("FAIL: spike should be service-routed but isServiceRouted returned false");
    process.exit(1);
  }
  console.log("  ✓ isServiceRouted(spike) = true");
  console.log(`  Services: ${spikeApp.manifest.services?.map((service) => service.id).join(", ")}`);
  console.log(`  Methods:  ${Object.keys(spikeApp.manifest.methods || {}).length} total`);

  // Step 3: Register in AppRegistry
  console.log("\nStep 3: Registering in AppRegistry...");
  const registry = new AppRegistry();
  registry.register(spikeApp.manifest, spikeApp.packageDir);
  const registeredSpike = registry.get("spike");
  if (!registeredSpike) {
    console.error("FAIL: spike not in registry after registration");
    process.exit(1);
  }
  console.log("  ✓ Spike registered in AppRegistry");

  // Step 4: Start services via ServiceManager
  console.log("\nStep 4: Starting spike services via ServiceManager...");
  const serviceManager = new ServiceManager({
    maxRestarts: 1,
    healthCheckIntervalMs: 60_000,  // long interval; we don't need periodic checks in this test
    initialHealthTimeoutMs: 10_000, // 10s timeout for initial health
    shutdownGracePeriodMs: 3_000,
  });

  const dataDir = mkdtempSync(join(tmpdir(), "spike-service-"));
  try {
    await serviceManager.startServices(spikeApp.manifest, spikeApp.packageDir, dataDir);
    console.log("  ✓ Services started successfully");
    await checkDispatch(serviceManager, spikeApp.manifest);
  } finally {
    // Step 8: Stop the stub even if dispatch fails.
    await serviceManager.stopAll();
    rmSync(dataDir, { recursive: true, force: true });
  }

  if (serviceManager.getServices("spike").length > 0) {
    throw new Error("Services still registered after stopAll");
  }
  console.log("\n✅ Rung 11 PASS — Spike service start + dispatch validated");
}

async function checkDispatch(
  serviceManager: ServiceManager,
  manifest: NexAppManifest,
) {
  // Step 5: Verify health
  if (!serviceManager.isServiceHealthy("spike", "engine")) {
    throw new Error("spike/engine is not healthy after startup");
  }
  console.log("  ✓ spike/engine is healthy");

  const services = serviceManager.getServices("spike");
  console.log(`  Port: ${services[0]?.port}`);
  console.log(`  PID:  ${services[0]?.process?.pid}`);

  // Step 6: Build service dispatch handlers
  console.log("\nStep 6: Building service dispatch handlers...");
  const handlers = buildServiceDispatchHandlers(
    manifest,
    () => serviceManager.getServiceClient("spike", "engine"),
  );
  console.log(`  ✓ Built ${handlers.size} dispatch handlers`);

  // Verify all manifest methods have handlers
  const manifestMethods = Object.keys(manifest.methods || {});
  const missingHandlers = manifestMethods.filter((m) => !handlers.has(m));
  if (missingHandlers.length > 0) {
    throw new Error("Missing handlers for: " + missingHandlers.join(", "));
  }
  console.log(`  ✓ All ${manifestMethods.length} manifest methods have dispatch handlers`);

  // Step 7: Call methods through dispatch
  console.log("\nStep 7: Dispatching method calls...");

  // 7a: spike.status
  console.log("  Calling spike.status...");
  const statusHandler = handlers.get("spike.status")!;
  const statusResult = await statusHandler(
    {},
    { user: { userId: "test-user", email: "test@example.com" }, requestId: "test-001" },
  );
  console.log(`  ✓ spike.status: ${JSON.stringify(statusResult)}`);

  // 7b: spike.ask
  console.log("  Calling spike.ask...");
  const askHandler = handlers.get("spike.ask")!;
  const askResult = await askHandler(
    { query: "How does authentication work?", tree_id: "tree-abc" },
    { user: { userId: "test-user", email: "test@example.com" }, requestId: "test-002" },
  );
  console.log(`  ✓ spike.ask: ${JSON.stringify(askResult).slice(0, 200)}`);

  // 7c: spike.repositories.list
  console.log("  Calling spike.repositories.list...");
  const repoListHandler = handlers.get("spike.repositories.list")!;
  const repoListResult = await repoListHandler(
    {},
    { user: { userId: "test-user" }, requestId: "test-003" },
  );
  console.log(`  ✓ spike.repositories.list: ${JSON.stringify(repoListResult)}`);

  // 7d: spike.sync
  console.log("  Calling spike.sync...");
  const syncHandler = handlers.get("spike.sync")!;
  const syncResult = await syncHandler(
    { tree_id: "tree-xyz", repo_id: "repo-1", ref: "main" },
    { user: { userId: "test-user" }, requestId: "test-004" },
  );
  console.log(`  ✓ spike.sync: ${JSON.stringify(syncResult)}`);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
