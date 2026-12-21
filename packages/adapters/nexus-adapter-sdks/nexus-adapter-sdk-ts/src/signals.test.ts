import { expect, it } from "vitest";
import { runAdapter } from "./run.js";

it("releases only its own signal listeners on success and failure", async () => {
  const listeners = () => [process.listeners("SIGTERM"), process.listeners("SIGINT")];
  const before = listeners();
  const adapter = {
    operations: {
      "adapter.connections.list": () => {
        expect(listeners().map((set) => set.length)).toEqual(before.map((set) => set.length + 1));
        return [];
      },
    },
  };
  const run = (command: string, requireRuntimeContext = false) =>
    runAdapter(adapter, { argv: ["node", "test", command], env: {}, patchConsole: false, requireRuntimeContext });
  expect(await run("adapter.connections.list")).toBe(0);
  expect(listeners()).toEqual(before);
  expect(await run("adapter.setup.submit")).toBe(1);
  expect(listeners()).toEqual(before);
  expect(await run("adapter.health", true)).toBe(1);
  expect(listeners()).toEqual(before);
});
