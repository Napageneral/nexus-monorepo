// ---------------------------------------------------------------------------
// SSH/SCP helper for app delivery to tenant VPSes
// ---------------------------------------------------------------------------

import { Client as SshClient, type ClientChannel } from "ssh2";
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SshConnectOpts = {
  host: string;        // Private IP (10.0.0.x)
  privateKeyPath: string;
  username?: string;    // default: "root"
  port?: number;        // default: 22
  timeoutMs?: number;   // default: 10000
};

export type ScpFileOpts = {
  client: SshClient;
  localPath: string;
  remotePath: string;
};

export type ExecCommandOpts = {
  client: SshClient;
  command: string;
  timeoutMs?: number;   // default: 30000
};

export type ExecResult = {
  stdout: string;
  stderr: string;
  code: number;
};

// ---------------------------------------------------------------------------
// connectToVPS
// ---------------------------------------------------------------------------

export function connectToVPS(opts: SshConnectOpts): Promise<SshClient> {
  return new Promise((resolve, reject) => {
    const client = new SshClient();
    const timeoutMs = opts.timeoutMs ?? 10_000;

    let privateKey: Buffer;
    try {
      privateKey = fs.readFileSync(opts.privateKeyPath);
    } catch (err) {
      reject(new Error(`ssh_key_read_failed: ${String(err)}`));
      return;
    }

    const timer = setTimeout(() => {
      client.end();
      reject(new Error(`ssh_connect_timeout: ${opts.host} (${timeoutMs}ms)`));
    }, timeoutMs);

    client.on("ready", () => {
      clearTimeout(timer);
      resolve(client);
    });

    client.on("error", (err: Error) => {
      clearTimeout(timer);
      reject(new Error(`ssh_connect_failed: ${opts.host} - ${err.message}`));
    });

    client.connect({
      host: opts.host,
      port: opts.port ?? 22,
      username: opts.username ?? "root",
      privateKey,
      readyTimeout: timeoutMs,
    });
  });
}

// ---------------------------------------------------------------------------
// scpFile — transfer a local file to remote path
// ---------------------------------------------------------------------------

export function scpFile(opts: ScpFileOpts): Promise<void> {
  return new Promise((resolve, reject) => {
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      opts.client.destroy();
      reject(new Error("scp_timeout"));
    }, 120_000);
    opts.client.sftp((err, sftp) => {
      if (expired) {
        sftp?.end();
        return;
      }
      if (err) {
        clearTimeout(timer);
        reject(new Error(`sftp_session_failed: ${err.message}`));
        return;
      }
      sftp.fastPut(opts.localPath, opts.remotePath, (putErr) => {
        clearTimeout(timer);
        sftp.end();
        if (putErr) {
          reject(new Error(`scp_write_failed: ${putErr.message}`));
          return;
        }
        resolve();
      });
    });
  });
}

// ---------------------------------------------------------------------------
// execCommand — run a command on remote host
// ---------------------------------------------------------------------------

const MAX_EXEC_OUTPUT_BYTES = 64 * 1024;

// A retired channel can still emit errors, including during destroy(). Keep
// only this stateless handler, so neither stream retains the command or output.
function ignoreLateError() {}

function retireChannel(stream: ClientChannel) {
  stream.on("error", ignoreLateError);
  stream.stderr.on("error", ignoreLateError);
  stream.destroy();
}

export function execCommand(opts: ExecCommandOpts): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    let channel: ClientChannel | undefined;
    let settled = false;
    let remaining = MAX_EXEC_OUTPUT_BYTES;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => finish("ssh_exec_timeout"), opts.timeoutMs ?? 30_000);

    function finish(failure?: string) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (channel) {
        channel.off("data", onStdout);
        channel.stderr.off("data", onStderr);
        channel.off("error", onError);
        channel.stderr.off("error", onError);
        channel.off("close", onClose);
        retireChannel(channel);
      }
      if (failure) {
        reject(new Error(failure));
      } else {
        resolve({
          stdout: Buffer.concat(stdout).toString(),
          stderr: Buffer.concat(stderr).toString(),
          code: 0,
        });
      }
    }

    function append(output: Buffer[], data: Buffer | string) {
      const bytes = Buffer.byteLength(data);
      if (bytes > remaining) return finish("ssh_exec_output_limit");
      remaining -= bytes;
      // Decode only at completion: a UTF-8 character may span chunks.
      if (bytes) output.push(Buffer.from(data));
    }
    const onStdout = (data: Buffer | string) => append(stdout, data);
    const onStderr = (data: Buffer | string) => append(stderr, data);
    const onError = () => finish("ssh_exec_failed");
    function onClose(code?: number | null, signal?: string | null) {
      if (code === 0 && signal == null) finish();
      else finish("ssh_exec_exit_failed");
    }

    try {
      opts.client.exec(opts.command, (err, stream) => {
        if (settled) {
          if (stream) retireChannel(stream);
          return;
        }
        channel = stream;
        if (err || !stream) return onError();

        stream.on("error", onError);
        stream.stderr.on("error", onError);
        stream.on("close", onClose);
        stream.on("data", onStdout);
        stream.stderr.on("data", onStderr);
      });
    } catch {
      onError();
    }
  });
}

// ---------------------------------------------------------------------------
async function hashFileSha256(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve());
    stream.on("error", reject);
  });
  return hash.digest("hex");
}

type PackageResult = { ok: true } | { ok: false; error: string; detail?: string };

// Only pre-dispatch staging can be retried safely. Once dispatched, a lost
// response does not tell us whether the runtime applied the operation.
async function postPackage(
  url: string,
  operation: "install" | "upgrade" | "uninstall",
  request: RequestInit,
  operationId: string,
): Promise<PackageResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120_000);
  try {
    const response = await fetch(url, { ...request, signal: controller.signal, redirect: "error" });
    if (response.ok) {
      void response.body?.cancel().catch(() => {});
      return { ok: true };
    }
    const reader = response.body?.getReader();
    let detail = "";
    if (reader) {
      const decoder = new TextDecoder();
      try {
        while (detail.length < 200) {
          const { done, value } = await reader.read();
          if (done) break;
          detail += decoder.decode(value.subarray(0, 800), { stream: true });
        }
        detail += decoder.decode();
      } finally {
        void reader.cancel().catch(() => {});
      }
    }
    return { ok: false, error: `runtime_${operation}_failed`, detail: detail.slice(0, 200) };
  } catch {
    const reason = controller.signal.aborted ? "timeout" : "transport";
    return { ok: false, error: `runtime_${operation}_indeterminate`, detail: `${reason}: ${operationId}` };
  } finally {
    clearTimeout(timer);
  }
}

function packageHeaders(token: string) {
  return { "content-type": "application/json", authorization: `Bearer ${token}` };
}

function uninstallRequest(opts: PackageTarget, operationId: string) {
  return {
    method: "POST",
    headers: packageHeaders(opts.runtimeBearerToken),
    body: JSON.stringify({
      kind: opts.kind,
      package_id: opts.packageId,
      operation_id: operationId,
    }),
  };
}

async function stagePackage(
  opts: SshDelivery,
  sshUsername: string,
  operationId: string,
  version: string,
) {
  const client = await connectToVPS({
    host: opts.host,
    privateKeyPath: opts.privateKeyPath,
    username: sshUsername,
  });
  try {
    const stagingDir = `/opt/nex/state/packages/staging/${operationId}`;
    const filename = `${opts.kind}-${opts.packageId}-${version}.tar.gz`;
    const remoteTarball = `${stagingDir}/${filename}`;
    const tempTarball = `/tmp/${operationId}-${filename}`;
    const mkdir = sshUsername === "root" ? "mkdir" : "sudo mkdir";
    await execCommand({ client, command: `${mkdir} -p ${stagingDir}` });
    await scpFile({
      client,
      localPath: opts.localTarballPath,
      remotePath: sshUsername === "root" ? remoteTarball : tempTarball,
    });
    if (sshUsername !== "root") {
      await execCommand({
        client,
        command: `sudo mv ${tempTarball} ${remoteTarball} && sudo chown nex:nex ${remoteTarball}`,
      });
    }
    return remoteTarball;
  } finally {
    client.end();
  }
}

function deliveryRequest(
  opts: SshDelivery | HttpDelivery,
  operationId: string,
  serverPath: string,
  sha256: string,
  size: number,
  version: { version: string } | { target_version: string },
) {
  return {
    method: "POST",
    headers: packageHeaders(opts.runtimeBearerToken),
    body: JSON.stringify({
      kind: opts.kind,
      package_id: opts.packageId,
      ...version,
      release_id: opts.releaseId ?? null,
      operation_id: operationId,
      staged_artifact: {
        server_path: serverPath,
        sha256,
        size_bytes: size,
      },
    }),
  };
}

// ---------------------------------------------------------------------------
// installPackageViaSSH — SCP tarball into staging + call runtime operator API
// ---------------------------------------------------------------------------

type SshTarget = PackageTarget & {
  host: string;
  privateKeyPath: string;
  runtimePort: number;
};

type PackageTarget = {
  kind: "runtime" | "app" | "adapter" | "service";
  packageId: string;
  runtimeBearerToken: string;
};

type HttpTarget = PackageTarget & { runtimeUrl: string };

type Artifact = {
  localTarballPath: string;
  releaseId?: string;
};

type SshDelivery = SshTarget & Artifact & { username?: string };
type HttpDelivery = HttpTarget & Artifact & {
  stagingHostRoot?: string;
  runtimeStagingRoot?: string;
};

type SshInstallOptions = SshDelivery & {
  version: string;
  retries?: number;
};

export async function installPackageViaSSH(opts: SshInstallOptions): Promise<PackageResult> {
  const maxRetries = opts.retries ?? 3;
  const sshUsername = opts.username ?? "root";
  let lastError = "";
  const operationId = `op-${randomUUID()}`;
  const sha256 = await hashFileSha256(opts.localTarballPath);
  const stats = fs.statSync(opts.localTarballPath);

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const remoteTarball = await stagePackage(opts, sshUsername, operationId, opts.version);
      const runtimeUrl = `http://${opts.host}:${opts.runtimePort}`;
      return postPackage(`${runtimeUrl}/api/operator/packages/install`, "install", deliveryRequest(
        opts, operationId, remoteTarball, sha256, stats.size, { version: opts.version },
      ), operationId);
    } catch (err) {
      lastError = String(err);
      if (attempt < maxRetries) {
        const backoffMs = Math.pow(2, attempt) * 1000;
        await new Promise(r => setTimeout(r, backoffMs));
      }
    }
  }

  return { ok: false, error: "ssh_delivery_failed", detail: lastError };
}

type HttpInstallOptions = HttpDelivery & {
  version: string;
};

export async function installPackageViaRuntimeHttp(opts: HttpInstallOptions): Promise<PackageResult> {
  return deliverViaHttp(opts, "install", opts.version);
}

async function deliverViaHttp(
  opts: HttpDelivery,
  operation: "install" | "upgrade",
  version: string,
): Promise<PackageResult> {
  try {
    // The POST carries a path, not the archive. Without a shared mount a
    // remote runtime needs SCP before dispatch, while fallback is still safe.
    const host = new URL(opts.runtimeUrl).hostname;
    const local = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
    const shared = opts.stagingHostRoot || process.env.NEXUS_PACKAGE_STAGING_DIR?.trim();
    if (!local && !shared) {
      return { ok: false, error: `runtime_${operation}_unreachable`, detail: "no shared staging root" };
    }
    const hostRoot = shared || "/opt/nex/state/packages/staging";
    const runtimeRoot = opts.runtimeStagingRoot || hostRoot;
    const operationId = `op-${randomUUID()}`;
    const filename = `${opts.kind}-${opts.packageId}-${version}.tar.gz`;
    const stagedDir = `${hostRoot.replace(/\/+$/g, "")}/${operationId}`;
    const stagedPath = `${runtimeRoot.replace(/\/+$/g, "")}/${operationId}/${filename}`;
    fs.mkdirSync(stagedDir, { recursive: true });
    fs.copyFileSync(opts.localTarballPath, `${stagedDir}/${filename}`);

    const sha256 = await hashFileSha256(opts.localTarballPath);
    const stats = fs.statSync(opts.localTarballPath);
    const url = `${opts.runtimeUrl.replace(/\/$/, "")}/api/operator/packages/${operation}`;
    return postPackage(url, operation, deliveryRequest(
      opts, operationId, stagedPath, sha256, stats.size,
      operation === "install" ? { version } : { target_version: version },
    ), operationId);
  } catch (err) {
    return { ok: false, error: `runtime_${operation}_unreachable`, detail: String(err) };
  }
}

// ---------------------------------------------------------------------------
// upgradePackageViaSSH — SCP tarball into staging + call runtime operator API
// ---------------------------------------------------------------------------

type SshUpgradeOptions = SshDelivery & {
  targetVersion: string;
};

export async function upgradePackageViaSSH(opts: SshUpgradeOptions): Promise<PackageResult> {
  const sshUsername = opts.username ?? "root";
  const operationId = `op-${randomUUID()}`;
  const sha256 = await hashFileSha256(opts.localTarballPath);
  const stats = fs.statSync(opts.localTarballPath);
  try {
    const remoteTarball = await stagePackage(opts, sshUsername, operationId, opts.targetVersion);
    const runtimeUrl = `http://${opts.host}:${opts.runtimePort}`;
    return postPackage(`${runtimeUrl}/api/operator/packages/upgrade`, "upgrade", deliveryRequest(
      opts, operationId, remoteTarball, sha256, stats.size, { target_version: opts.targetVersion },
    ), operationId);
  } catch (err) {
    return { ok: false, error: "ssh_delivery_failed", detail: String(err) };
  }
}

type HttpUpgradeOptions = HttpDelivery & {
  targetVersion: string;
};

export async function upgradePackageViaRuntimeHttp(opts: HttpUpgradeOptions): Promise<PackageResult> {
  return deliverViaHttp(opts, "upgrade", opts.targetVersion);
}

// ---------------------------------------------------------------------------
// uninstallPackageViaSSH — call runtime operator uninstall API
// ---------------------------------------------------------------------------

export async function uninstallPackageViaSSH(opts: SshTarget): Promise<PackageResult> {
  const runtimeUrl = `http://${opts.host}:${opts.runtimePort}`;
  return uninstallPackage(opts, () => runtimeUrl);
}

export async function uninstallPackageViaRuntimeHttp(opts: HttpTarget): Promise<PackageResult> {
  return uninstallPackage(opts, () => opts.runtimeUrl.replace(/\/$/, ""));
}

async function uninstallPackage(opts: PackageTarget, runtimeUrl: () => string): Promise<PackageResult> {
  const url = `${runtimeUrl()}/api/operator/packages/uninstall`;
  const operationId = `op-${randomUUID()}`;
  return postPackage(url, "uninstall", uninstallRequest(opts, operationId), operationId);
}
