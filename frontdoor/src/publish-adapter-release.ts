import {
  readReleaseArtifact,
  saveRelease,
  saveVariant,
  sha256,
} from "./release-artifact.js";
import { FrontdoorStore } from "./frontdoor-store.js";

export type PublishAdapterReleaseParams = {
  store: FrontdoorStore;
  packageRoot: string;
  tarballPath: string;
  targetOs?: string;
  targetArch?: string;
  channel?: string;
  publishedAtMs?: number;
};

export type PublishAdapterReleaseResult = {
  ok: true;
  package_id: string;
  version: string;
  release_id: string;
  variant_id: string;
  target_os: string;
  target_arch: string;
  tarball_path: string;
  sha256: string;
  size_bytes: number;
};

export async function publishAdapterRelease(
  params: PublishAdapterReleaseParams,
): Promise<PublishAdapterReleaseResult> {
  const artifact = readReleaseArtifact(params, "adapter");
  const { packageId, displayName, description, tarballPath } = artifact;
  const digest = await sha256(tarballPath);

  params.store.upsertPackage({
    packageId,
    kind: "adapter",
    displayName,
    description,
  });
  saveRelease(params, artifact);
  return saveVariant(params, artifact, digest);
}
