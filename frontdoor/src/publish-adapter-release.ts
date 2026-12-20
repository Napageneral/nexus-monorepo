import {
  readReleaseArtifact,
  saveRelease,
  saveVariant,
  sha256,
  type PublishReleaseParams,
  type PublishReleaseResult,
} from "./release-artifact.js";

export type PublishAdapterReleaseParams = PublishReleaseParams;
export type PublishAdapterReleaseResult = PublishReleaseResult;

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
