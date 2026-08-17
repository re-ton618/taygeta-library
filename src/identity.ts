import bs58 from "bs58";
import { AppError } from "./errors";

function canonicalValue(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Canonical JSON cannot contain non-finite numbers");
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => {
      if (entry === undefined) throw new TypeError("Canonical JSON arrays cannot contain undefined");
      return canonicalValue(entry);
    });
  }
  if (typeof value === "object") {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw new TypeError("Canonical JSON requires plain objects");
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalValue(entry)]));
  }
  throw new TypeError(`Unsupported canonical JSON value: ${typeof value}`);
}

export function canonicalize(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(canonicalValue(value)));
}

export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes)));
}

export function candidateId(hash: Uint8Array, prefixLength: number): string {
  return bs58.encode(hash.subarray(0, prefixLength));
}

export function validateId(id: string): Uint8Array {
  if (id.length < 21 || id.length > 44 || !/^[1-9A-HJ-NP-Za-km-z]+$/.test(id)) {
    throw new AppError(400, "INVALID_ID", "Share ID is invalid");
  }
  try {
    const decoded = bs58.decode(id);
    if (decoded.length < 16 || decoded.length > 32 || bs58.encode(decoded) !== id) throw new Error("invalid decoded length");
    return decoded;
  } catch {
    throw new AppError(400, "INVALID_ID", "Share ID is invalid");
  }
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
