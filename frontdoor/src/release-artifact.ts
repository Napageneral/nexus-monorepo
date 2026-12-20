import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { FrontdoorStore } from "./frontdoor-store.js";

export type PublishReleaseParams = {
  store: FrontdoorStore;
  packageRoot: string;
  tarballPath: string;
  targetOs?: string;
  targetArch?: string;
  channel?: string;
  publishedAtMs?: number;
};

export type PublishReleaseResult = {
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

export type AppManifestRequirementRef = {
  id?: string;
  version?: string;
};

export type AppManifestRequires = {
  apps?: AppManifestRequirementRef[];
  adapters?: AppManifestRequirementRef[];
};

type AppManifestHosting = {
  required_server_class?: unknown;
  deployment_class?: unknown;
};

export async function sha256(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve());
  });
  return hash.digest("hex");
}

function validateHostingPolicy(hosting: AppManifestHosting | undefined, manifestPath: string): void {
  if (!hosting) {
    return;
  }
  if (
    hosting.required_server_class !== undefined &&
    hosting.required_server_class !== "standard" &&
    hosting.required_server_class !== "compliant"
  ) {
    throw new Error(`invalid hosting.required_server_class in ${manifestPath}`);
  }
  if (
    hosting.deployment_class !== undefined &&
    hosting.deployment_class !== "customer_server" &&
    hosting.deployment_class !== "product_control_plane"
  ) {
    throw new Error(`invalid hosting.deployment_class in ${manifestPath}`);
  }
}

export function readReleaseArtifact(
  params: PublishReleaseParams,
  packageType: "app" | "adapter",
) {
  const packageRoot = path.resolve(params.packageRoot);
  const tarballPath = path.resolve(params.tarballPath);
  const manifestPath = path.join(packageRoot, `${packageType}.nexus.json`);

  if (!fs.existsSync(manifestPath)) {
    throw new Error(`missing ${packageType} manifest: ${manifestPath}`);
  }
  if (!fs.existsSync(tarballPath)) {
    throw new Error(`missing tarball: ${tarballPath}`);
  }

  const text = fs.readFileSync(manifestPath, "utf8");
  let manifest: {
    id?: string;
    version?: string;
    displayName?: string;
    name?: string;
    description?: string;
    requires?: AppManifestRequires;
    hosting?: AppManifestHosting;
  };
  try {
    manifest = JSON.parse(text);
  } catch {
    throw new Error(`invalid JSON in ${packageType} manifest: ${manifestPath}`);
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error(`expected a JSON object in ${packageType} manifest: ${manifestPath}`);
  }
  const packageId = String(manifest.id ?? "").trim();
  const version = String(manifest.version ?? "").trim();
  const displayName = String(manifest.displayName ?? manifest.name ?? packageId).trim();
  const description = String(manifest.description ?? "").trim() || undefined;
  if (!packageId || !version || !displayName) {
    throw new Error(`invalid ${packageType} manifest in ${manifestPath}`);
  }
  validateHostingPolicy(manifest.hosting, manifestPath);

  const targetOs = params.targetOs?.trim() || process.platform;
  const targetArch = params.targetArch?.trim() || process.arch;
  const releaseId = `rel-${packageId}-${version}`;
  const variantId = `variant-${packageId}-${version}-${targetOs}-${targetArch}`;
  const stats = fs.statSync(tarballPath);
  return {
    manifest, manifestPath, packageId, version, displayName, description,
    targetOs, targetArch, releaseId, variantId, tarballPath, stats,
  };
}

type ReleaseArtifact = ReturnType<typeof readReleaseArtifact>;

export function saveRelease(params: PublishReleaseParams, artifact: ReleaseArtifact) {
  const { releaseId, packageId, version, manifestPath } = artifact;
  params.store.upsertPackageRelease({
    releaseId,
    packageId,
    version,
    manifestJson: fs.readFileSync(manifestPath, "utf8"),
    channel: params.channel || "stable",
    status: "published",
    publishedAtMs: params.publishedAtMs,
  });
}

export function saveVariant(
  params: PublishReleaseParams,
  artifact: ReleaseArtifact,
  digest: string,
): PublishReleaseResult {
  const { variantId, releaseId, targetOs, targetArch, tarballPath, stats, packageId, version } = artifact;
  params.store.upsertPackageReleaseVariant({
    variantId,
    releaseId,
    targetOs,
    targetArch,
    packageFormat: "tar.gz",
    tarballPath,
    sha256: digest,
    sizeBytes: stats.size,
  });

  return {
    ok: true,
    package_id: packageId,
    version,
    release_id: releaseId,
    variant_id: variantId,
    target_os: targetOs,
    target_arch: targetArch,
    tarball_path: tarballPath,
    sha256: digest,
    size_bytes: stats.size,
  };
}
