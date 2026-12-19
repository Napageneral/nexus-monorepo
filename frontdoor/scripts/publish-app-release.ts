import { runPublishCommand } from "./publish-release-cli.js";
import { publishAppRelease } from "../src/publish-app-release.js";

function usage(): string {
  return [
    "Usage:",
    "  pnpm exec tsx ./scripts/publish-app-release.ts \\",
    "    --package-root /abs/path/to/app-root \\",
    "    --tarball /abs/path/to/dist/pkg.tar.gz \\",
    "    [--frontdoor-db /abs/path/to/frontdoor.db] \\",
    "    [--config /abs/path/to/frontdoor.config.json] \\",
    "    [--target-os linux] [--target-arch arm64] [--channel stable]",
  ].join("\n");
}

await runPublishCommand(usage, publishAppRelease);
