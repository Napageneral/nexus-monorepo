import { getPublicKeyAsync, signAsync, utils } from "@noble/ed25519";

type StoredIdentity = {
  version: 1;
  deviceId: string;
  publicKey: string;
  privateKey: string;
  createdAtMs: number;
};

export type DeviceIdentity = {
  deviceId: string;
  publicKey: string;
  privateKey: string;
};

const STORAGE_KEY = "nexus-device-identity";
const LEGACY_STORAGE_KEY = "nexus-device-identity-v1";

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}

function base64UrlDecode(input: string): Uint8Array {
  const normalized = input.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function fingerprintPublicKey(publicKey: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", publicKey.slice().buffer);
  return bytesToHex(new Uint8Array(hash));
}

async function generateIdentity(): Promise<DeviceIdentity> {
  const privateKey = utils.randomSecretKey();
  const publicKey = await getPublicKeyAsync(privateKey);
  const deviceId = await fingerprintPublicKey(publicKey);
  return {
    deviceId,
    publicKey: base64UrlEncode(publicKey),
    privateKey: base64UrlEncode(privateKey),
  };
}

function storeIdentity(identity: StoredIdentity) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(identity));
  localStorage.removeItem(LEGACY_STORAGE_KEY);
}

export async function loadOrCreateDeviceIdentity(): Promise<DeviceIdentity> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY) ?? localStorage.getItem(LEGACY_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as StoredIdentity;
      if (
        parsed?.version === 1 &&
        typeof parsed.deviceId === "string" &&
        typeof parsed.publicKey === "string" &&
        typeof parsed.privateKey === "string"
      ) {
        const { publicKey, privateKey } = parsed;
        const deviceId = await fingerprintPublicKey(base64UrlDecode(publicKey));
        if (deviceId !== parsed.deviceId || !localStorage.getItem(STORAGE_KEY)) {
          storeIdentity({ ...parsed, deviceId });
        }
        return { deviceId, publicKey, privateKey };
      }
    }
  } catch {
    console.warn("[console] Could not restore device identity, generating a new one");
  }

  const identity = await generateIdentity();
  storeIdentity({ version: 1, ...identity, createdAtMs: Date.now() });
  return identity;
}

export async function signDevicePayload(privateKeyBase64Url: string, payload: string) {
  const key = base64UrlDecode(privateKeyBase64Url);
  const data = new TextEncoder().encode(payload);
  const sig = await signAsync(data, key);
  return base64UrlEncode(sig);
}

const ML_DSA = "ML-DSA-65";
const ML_STORE = "identities";
export type MlDeviceIdentity = { deviceId: string; publicKey: string; privateKey: CryptoKey };

// Never serialize a private key into localStorage. IndexedDB clones non-extractable
// CryptoKeys. A transaction serializes two tabs enrolling at the same time.
function openIdentities(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("nexus-device-ml-dsa-65", 1);
    request.onupgradeneeded = () => request.result.createObjectStore(ML_STORE);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

function readOrAdd(db: IDBDatabase, candidate?: CryptoKeyPair): Promise<CryptoKeyPair | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ML_STORE, candidate ? "readwrite" : "readonly");
    const store = tx.objectStore(ML_STORE);
    const request = store.get("current");
    tx.onabort = () => reject(tx.error ?? new Error("Device key storage unavailable"));
    tx.oncomplete = () => resolve(request.result ?? candidate);
    request.onsuccess = () => {
      if (request.result === undefined && candidate) store.add(candidate, "current");
    };
  });
}

export function loadOrCreateMlDsaIdentity(): Promise<MlDeviceIdentity> {
  return mlDsaIdentity(true);
}

export function loadExistingMlDsaIdentity(): Promise<MlDeviceIdentity> {
  return mlDsaIdentity(false);
}

async function mlDsaIdentity(create: boolean): Promise<MlDeviceIdentity> {
  const db = await openIdentities();
  let pair;
  try {
    pair = await readOrAdd(db);
    if (pair === undefined) {
      if (!create) throw new Error("ML-DSA status reads require an existing device key");
      const created = await crypto.subtle.generateKey({ name: ML_DSA }, false, ["sign", "verify"]);
      if (!("privateKey" in created)) throw new Error("Expected a device key pair");
      pair = await readOrAdd(db, created);
    }
  } finally {
    db.close();
  }
  if (!pair || pair.privateKey.extractable || pair.privateKey.algorithm.name !== ML_DSA ||
      pair.publicKey.algorithm.name !== ML_DSA) throw new Error("Invalid ML-DSA device key");
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw-public" as KeyFormat, pair.publicKey));
  if (raw.byteLength !== 1952) throw new Error("Unexpected ML-DSA-65 public key length");
  return { deviceId: await fingerprintPublicKey(raw), publicKey: base64UrlEncode(raw), privateKey: pair.privateKey };
}

export async function signMlDsaPayload(key: CryptoKey, payload: string) {
  const sig = await crypto.subtle.sign({ name: ML_DSA }, key, new TextEncoder().encode(payload));
  if (sig.byteLength !== 3309) throw new Error("Unexpected ML-DSA-65 signature length");
  return base64UrlEncode(new Uint8Array(sig));
}
