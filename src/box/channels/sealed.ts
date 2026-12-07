// A JSON file that is encrypted at rest when a key is available: the channel
// owners list and the WhatsApp session. A sealed file starts with the five
// bytes "SEAL" 0x01, so whether a file is sealed is known, not guessed; after
// that header come a 12-byte nonce, the 16-byte AES-256-GCM tag and the
// ciphertext. Without a key the file is plain JSON. A sealed file is never read
// without a key that opens it: with no key, or one it was not sealed with,
// reading it throws (SealedNoKeyError, SealedUnreadableError), as it does for a
// file that is not JSON. Writing without a key never replaces a sealed file;
// writing with a key replaces whatever is there, so callers that could not read
// a file do not write it.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { replaceFileSync } from "../../shared/replace-file";

const HEADER = Buffer.from([0x53, 0x45, 0x41, 0x4c, 0x01]); // "SEAL", version 1
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/** The file on disk is sealed and no key was given. */
export class SealedNoKeyError extends Error {
  constructor() {
    super("The file is encrypted and no key is available to read or replace it.");
    this.name = "SealedNoKeyError";
  }
}

/** The file on disk exists but can't be read: sealed with another key, cut short or altered, or not JSON. */
export class SealedUnreadableError extends Error {
  constructor() {
    super("The file can't be read.");
    this.name = "SealedUnreadableError";
  }
}

/** Writes JSON to `path`. With a key (32 bytes): AES-256-GCM, a fresh 12-byte nonce per write, stored after the header as nonce + tag + ciphertext. Without: plain JSON, refused (SealedNoKeyError) when the file there is sealed. Either way the file is written atomically with mode 0o600. */
export function writeSealed(path: string, key: Buffer | null, value: unknown): void {
  checkKey(key);
  if (key === null) {
    const existing = readIfPresent(path);
    if (existing !== null && isSealed(existing)) throw new SealedNoKeyError();
  }
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError("writeSealed: the value has no JSON form.");
  const bytes = key === null ? Buffer.from(json, "utf8") : seal(key, Buffer.from(json, "utf8"));
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, bytes, { mode: 0o600 });
  replaceFileSync(temp, path);
}

/**
 * Null only when there is no file. Throws SealedNoKeyError when the file is sealed and `key` is null, and
 * SealedUnreadableError when it can't be decrypted with `key` or does not parse. A plain file is read as
 * plain even when a key is given.
 */
export function readSealed<T>(path: string, key: Buffer | null): T | null {
  checkKey(key);
  const bytes = readIfPresent(path);
  if (bytes === null) return null;
  let json: Buffer;
  if (isSealed(bytes)) {
    if (key === null) throw new SealedNoKeyError();
    const opened = open(key, bytes);
    if (opened === null) throw new SealedUnreadableError();
    json = opened;
  } else {
    json = bytes;
  }
  try {
    return JSON.parse(json.toString("utf8")) as T;
  } catch {
    throw new SealedUnreadableError();
  }
}

function checkKey(key: Buffer | null): void {
  if (key !== null && key.length !== KEY_BYTES) throw new Error(`A sealing key must be ${KEY_BYTES} bytes.`);
}

function isSealed(bytes: Buffer): boolean {
  return bytes.length >= HEADER.length && bytes.subarray(0, HEADER.length).equals(HEADER);
}

/** The file's bytes, or null when there is no file. Any other read error is thrown. */
function readIfPresent(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function seal(key: Buffer, plain: Buffer): Buffer {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([HEADER, nonce, cipher.getAuthTag(), ciphertext]);
}

/** The plain bytes of a sealed file, or null when it is cut short, altered or sealed with another key. */
function open(key: Buffer, bytes: Buffer): Buffer | null {
  const body = bytes.subarray(HEADER.length);
  if (body.length < NONCE_BYTES + TAG_BYTES) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, body.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAuthTag(body.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(body.subarray(NONCE_BYTES + TAG_BYTES)), decipher.final()]);
  } catch {
    return null;
  }
}
