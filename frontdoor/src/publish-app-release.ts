import {
  readReleaseArtifact,
  saveRelease,
  saveVariant,
  sha256,
  type AppManifestRequirementRef,
  type AppManifestRequires,
} from "./release-artifact.js";
import { FrontdoorStore } from "./frontdoor-store.js";
import { syncProductFromManifest, type ProductSyncResult } from "./product-sync.js";

export type PublishAppReleaseParams = {
  store: FrontdoorStore;
  packageRoot: string;
  tarballPath: string;
  targetOs?: string;
  targetArch?: string;
  channel?: string;
  publishedAtMs?: number;
};

export type PublishAppReleaseResult = {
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
  product_sync: ProductSyncResult;
};

type ManifestDependencyClass = "app" | "adapter";

function extractReleaseDependencies(manifest: {
  id?: string;
  requires?: AppManifestRequires;
}): Array<{
  dependencyClass: ManifestDependencyClass;
  dependencyPackageId: string;
  versionConstraint: string;
  sortOrder: number;
}> {
  const packageId = String(manifest.id ?? "").trim();
  const seen = new Set<string>();
  const out: Array<{
    dependencyClass: ManifestDependencyClass;
    dependencyPackageId: string;
    versionConstraint: string;
    sortOrder: number;
  }> = [];

  const appendGroup = (dependencyClass: ManifestDependencyClass, entries: AppManifestRequirementRef[] | undefined) => {
    if (!Array.isArray(entries)) {
      return;
    }
    for (const entry of entries) {
      const dependencyPackageId = String(entry?.id ?? "").trim();
      if (!dependencyPackageId) {
        throw new Error(`invalid dependency in requires.${dependencyClass}s: missing id`);
      }
      if (dependencyPackageId === packageId) {
        throw new Error(`invalid dependency in requires.${dependencyClass}s: self-dependency "${dependencyPackageId}"`);
      }
      const versionConstraint = String(entry?.version ?? "latest").trim() || "latest";
      const key = `${dependencyClass}:${dependencyPackageId}`;
      if (seen.has(key)) {
        throw new Error(`duplicate dependency in requires.${dependencyClass}s: "${dependencyPackageId}"`);
      }
      seen.add(key);
      out.push({
        dependencyClass,
        dependencyPackageId,
        versionConstraint,
        sortOrder: out.length,
      });
    }
  };

  appendGroup("app", manifest.requires?.apps);
  appendGroup("adapter", manifest.requires?.adapters);
  return out;
}

export async function publishAppRelease(
  params: PublishAppReleaseParams,
): Promise<PublishAppReleaseResult> {
  const artifact = readReleaseArtifact(params, "app");
  const { manifest, manifestPath, releaseId, packageId, displayName, description, tarballPath } = artifact;
  const digest = await sha256(tarballPath);
  const dependencies = extractReleaseDependencies(manifest);

  const productSync = await syncProductFromManifest(params.store, manifestPath);
  params.store.upsertPackage({
    packageId,
    kind: "app",
    displayName,
    description,
    productId: packageId,
  });
  for (const dependency of dependencies) {
    params.store.upsertPackage({
      packageId: dependency.dependencyPackageId,
      kind: dependency.dependencyClass,
      displayName: dependency.dependencyPackageId,
    });
  }
  saveRelease(params, artifact);
  params.store.replacePackageReleaseDependencies(releaseId, dependencies);
  return { ...saveVariant(params, artifact, digest), product_sync: productSync };
}
