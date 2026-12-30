import { createPrivateKey, createPublicKey, randomBytes, sign as nodeSign } from "node:crypto";
import { BACKUP_MIN_PASSWORD, DirectoryAction, createBackup, deriveDmKeyBits, deriveSettingsKeyBits } from "@squorli/protocol";
import { KEYED_SECRETS, type BridgeBackup } from "@squorli/web/platform/bridge";
import { inTurn } from "./secretsStore";

/**
 * The key vault (4 October 2026, security audit C1, measure 3.3; docs/features/desktop.md): the seeds of the account keys
 * (the identity's, the server accounts') stay in the main process. The page names a key by its public half and gets
 * signatures over the protocol's known message formats, the derived keys of direct messages and of the sealed settings
 * (as bytes it imports into keys it cannot read out) and the password backup of the seed; it never gets a seed. A script
 * that gets into the page can use the keys while the app runs, but cannot take them along.
 *
 * Pure: no Electron import (tested). `KeyVault` keeps the seeds in whatever storage it is given (secrets.ts: one entry of
 * the encrypted store, `KEY_VAULT_ENTRY`). Ed25519 through Node's crypto (the same curve as the client's @noble/ed25519;
 * the test checks a vector of RFC 8032), the derivations are the protocol's own functions, so page and shell agree.
 */

/** The seeds by public key, as stored. */
export type VaultKeys = Record<string, string>;
export type VaultStorage = { read(): VaultKeys; write(keys: VaultKeys): Promise<boolean> };

const HEX32 = /^[0-9a-f]{64}$/;
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const MESSAGE_MAX = 256_000;
const PASSWORD_MAX = 1024;
const CONTEXT_MAX = 253;

const privateKeyOf = (seedHex: string) => createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, Buffer.from(seedHex, "hex")]), format: "der", type: "pkcs8" });
/** The public half (hex) of a seed. */
export function publicKeyOfSeed(seedHex: string): string {
  const spki = createPublicKey(privateKeyOf(seedHex)).export({ type: "spki", format: "der" }) as Buffer;
  return spki.subarray(spki.length - 32).toString("hex");
}
/** The DER form of a public key, for `crypto.verify` in tests and checks. */
export const spkiOf = (publicKeyHex: string): Buffer => Buffer.concat([SPKI_PREFIX, Buffer.from(publicKeyHex, "hex")]);

/**
 * The first line of every message the account's key signs in the protocol: the chat login (`chatLoginMessage`,
 * `challengeMessage`), the directory's registration, backup, socket and actions, the server accounts' registration and
 * claim. What a device key signs (`squorli-device…`, the session proof) is not here: the page holds those keys itself.
 */
const SIGNABLE_FIRST_LINES = new Set<string>([
  "community-chat-login", "community-directory-register", "community-directory-backup", "community-directory-ws",
  "squorli-local-register", "squorli-local-claim",
  ...DirectoryAction.options.map((action) => `community-directory-${action}`),
]);
/** Whether the vault signs a message: one of the known formats, not too long. */
export function isSignable(message: unknown): message is string {
  if (typeof message !== "string" || message.length > MESSAGE_MAX) return false;
  const nl = message.indexOf("\n");
  return nl > 0 && SIGNABLE_FIRST_LINES.has(message.slice(0, nl));
}
const isPublicKey = (value: unknown): value is string => typeof value === "string" && HEX32.test(value);

export class KeyVault {
  private keys: VaultKeys;
  /** Changes run one after another: each stores all keys, so two at once would lose one of them. */
  private readonly turn = inTurn();
  constructor(private readonly storage: VaultStorage) {
    const read = storage.read();
    this.keys = Object.fromEntries(Object.entries(read).filter(([k, v]) => HEX32.test(k) && HEX32.test(v)));
  }
  /** The public keys the vault holds. */
  list(): string[] { return Object.keys(this.keys); }
  has(publicKey: unknown): boolean { return isPublicKey(publicKey) && publicKey in this.keys; }
  /** Store what `change` makes of the keys as they are by then (null: nothing to change); false when the storage refused. */
  private save(change: (keys: VaultKeys) => VaultKeys | null): Promise<boolean> {
    return this.turn(async () => {
      const next = change(this.keys);
      if (!next) return true;
      if (!await this.storage.write(next)) return false;
      this.keys = next;
      return true;
    });
  }
  /** A fresh key; its public half, or null when the storage refused. */
  generate(): Promise<string | null> { return this.import(randomBytes(32).toString("hex")); }
  /** Take a seed in (the page recovered it from a backup); its public half, or null for a seed that is no seed or a storage that refused. */
  async import(seed: unknown): Promise<string | null> {
    if (typeof seed !== "string" || !HEX32.test(seed)) return null;
    const publicKey = publicKeyOfSeed(seed);
    return await this.save((keys) => (keys[publicKey] === seed ? null : { ...keys, [publicKey]: seed })) ? publicKey : null;
  }
  /** Take a seed in only when it belongs to `publicKey` (an entry of the page named both). */
  async importFor(publicKey: string, seed: string): Promise<boolean> {
    return HEX32.test(seed) && publicKeyOfSeed(seed) === publicKey && await this.import(seed) === publicKey;
  }
  async forget(publicKey: unknown): Promise<void> {
    await this.save((keys) => {
      if (!isPublicKey(publicKey) || !(publicKey in keys)) return null;
      const { [publicKey]: _gone, ...rest } = keys;
      return rest;
    });
  }
  /** Keep only the keys the page's entries name (at a start, before the page runs: a key nothing names is nobody's). */
  async prune(named: Iterable<string>): Promise<string[]> {
    const keep = new Set(named);
    let gone: string[] = [];
    await this.save((keys) => {
      gone = Object.keys(keys).filter((k) => !keep.has(k));
      return gone.length ? Object.fromEntries(Object.entries(keys).filter(([k]) => keep.has(k))) : null;
    });
    return gone;
  }
  /** The signature (hex) of a known message format; null for an unknown key or any other message. */
  sign(publicKey: unknown, message: unknown): string | null {
    if (!this.has(publicKey) || !isSignable(message)) return null;
    return nodeSign(null, Buffer.from(message, "utf8"), privateKeyOf(this.keys[publicKey as string]!)).toString("hex");
  }
  /** The pair key of direct messages with `peer`, as hex bytes; the page imports them. */
  async dmKey(publicKey: unknown, peer: unknown): Promise<string | null> {
    if (!this.has(publicKey) || !isPublicKey(peer)) return null;
    return Buffer.from(await deriveDmKeyBits(this.keys[publicKey as string]!, publicKey as string, peer)).toString("hex");
  }
  /** The key of the account's sealed settings, as hex bytes. */
  async settingsKey(publicKey: unknown): Promise<string | null> {
    if (!this.has(publicKey)) return null;
    return Buffer.from(await deriveSettingsKeyBits(this.keys[publicKey as string]!, publicKey as string)).toString("hex");
  }
  /**
   * The seed encrypted with a password (the protocol's backup, Argon2id since 5 October 2026; `context` binds a server
   * account's backup to its host). The floor is the sign-in's (BACKUP_MIN_PASSWORD): a backup from before is stored anew
   * under its own password after a sign-in, which may be that short; the forms hold a new password to BACKUP_NEW_MIN_PASSWORD.
   */
  async backup(publicKey: unknown, password: unknown, context: unknown, kdf?: unknown): Promise<BridgeBackup | null> {
    if (!this.has(publicKey) || typeof password !== "string" || password.length < BACKUP_MIN_PASSWORD || password.length > PASSWORD_MAX) return null;
    if (context !== undefined && (typeof context !== "string" || context.length === 0 || context.length > CONTEXT_MAX)) return null;
    // `kdf` names PBKDF2 for a server or directory from before Argon2id (identity.ts `backupOf`); anything else is Argon2id.
    if (kdf !== undefined && kdf !== "argon2id" && kdf !== "pbkdf2-sha256") return null;
    return createBackup(password, this.keys[publicKey as string]!, { kdf: kdf === "pbkdf2-sha256" ? "pbkdf2-sha256" : "argon2id" }, context);
  }
}

/**
 * An entry of the page's secrets without its seeds: the identity's `privateKey` and every server account's go into the
 * vault, the entry keeps the public halves (the client reads a missing seed as "the vault's"). An entry whose seed does not
 * belong to its public key is left as it is (the page keeps what it had); anything but the two keyed entries, or what is
 * not JSON, passes through unchanged.
 */
export async function takeSeeds(vault: KeyVault, entry: string, json: string): Promise<string> {
  if (!(KEYED_SECRETS as readonly string[]).includes(entry)) return json;
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return json; }
  const strip = async (o: unknown): Promise<boolean> => {
    if (!o || typeof o !== "object") return false;
    const r = o as Record<string, unknown>;
    if (typeof r.privateKey !== "string" || !isPublicKey(r.publicKey) || !await vault.importFor(r.publicKey, r.privateKey)) return false;
    delete r.privateKey;
    return true;
  };
  let changed = false;
  if (entry === "chat.identity.v1") changed = await strip(parsed);
  else if (parsed && typeof parsed === "object") for (const account of Object.values(parsed as Record<string, unknown>)) changed = await strip(account) || changed;
  return changed ? JSON.stringify(parsed) : json;
}

/** The public keys an entry of the page names (the identity's, each server account's), for `prune`. */
export function namedKeys(entry: string, json: string | null): string[] {
  if (json === null || !(KEYED_SECRETS as readonly string[]).includes(entry)) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return []; }
  const keyOf = (o: unknown): string[] => (o && typeof o === "object" && isPublicKey((o as { publicKey?: unknown }).publicKey) ? [(o as { publicKey: string }).publicKey] : []);
  if (entry === "chat.identity.v1") return keyOf(parsed);
  return parsed && typeof parsed === "object" ? Object.values(parsed as Record<string, unknown>).flatMap(keyOf) : [];
}
