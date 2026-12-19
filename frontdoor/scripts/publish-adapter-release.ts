import { runPublishCommand } from "./publish-release-cli.js";
import { publishAdapterRelease } from "../src/publish-adapter-release.js";

function usage(): string {
  return [
    "Usage:",
    "  pnpm exec tsx ./scripts/publish-adapter-release.ts \\",
    "    --package-root /abs/path/to/adapter-root \\",
    "    --tarball /abs/path/to/dist/package.tar.gz \\",
    "    [--frontdoor-db /abs/path/to/frontdoor.db] \\",
    "    [--config /abs/path/to/frontdoor.config.json] \\",
    "    [--target-os linux] [--target-arch arm64] [--channel stable]",
  ].join("\n");
}

await runPublishCommand(usage, publishAdapterRelease);
