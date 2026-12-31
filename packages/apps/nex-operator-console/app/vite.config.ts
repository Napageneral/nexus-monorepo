import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const here = path.dirname(fileURLToPath(import.meta.url));

function normalizeBase(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    return "/";
  }
  if (trimmed === "./") {
    return "./";
  }
  if (trimmed.endsWith("/")) {
    return trimmed;
  }
  return `${trimmed}/`;
}

export default defineConfig(() => {
  const algorithm = process.env.NEXUS_CONTROL_UI_DEVICE_ALGORITHM ?? "ed25519";
  if (!["ed25519", "ml-dsa-65"].includes(algorithm)) throw new Error("Unknown device algorithm");
  const envBase = process.env.NEXUS_CONTROL_UI_BASE_PATH?.trim();
  const base = envBase ? normalizeBase(envBase) : "./";
  return {
    base,
    define: { __NEX_ML_DSA_REQUIRED__: JSON.stringify(algorithm === "ml-dsa-65") },
    publicDir: path.resolve(here, "public"),
    optimizeDeps: {
      include: ["lit/directives/repeat.js"],
    },
    build: {
      outDir: path.resolve(here, "dist"),
      emptyOutDir: true,
      sourcemap: true,
    },
    server: {
      host: true,
      port: 5173,
      strictPort: true,
      headers: {
        // Allow embedding in frontdoor shell iframe during development
        "X-Frame-Options": "SAMEORIGIN",
        "Content-Security-Policy": "frame-ancestors 'self' http://localhost:* http://127.0.0.1:*",
      },
    },
  };
});
