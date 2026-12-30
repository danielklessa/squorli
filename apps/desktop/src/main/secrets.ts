import { ipcMain, safeStorage, type IpcMainEvent } from "electron";
import { copyFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IPC, SECRET_KEYS } from "@squorli/web/platform/bridge";
import { takeSeeds, type KeyVault } from "./keyVaultLogic";
import { NO_STORE, inTurn, openStore, type SecretsFile } from "./secretsStore";

/**
 * The client's secrets (the identity key, the server accounts' keys and tokens), encrypted with the operating system's key
 * store through Electron's `safeStorage` (Windows: DPAPI, macOS: Keychain, Linux: the desktop's secret service) in
 * `<userData>/secrets.json` (25 September 2026, docs/features/desktop.md, "Keys in safeStorage"). Until then the client kept
 * them unencrypted in the origin's localStorage; it moves them over itself (identity.ts).
 *
 * Since 4 October 2026 (security audit C1, keyVault.ts) the seeds of the account keys are the vault's: an entry the page
 * stores or reads passes through `takeSeeds`, so a `privateKey` the page still has (an app from before, a value moved out
 * of localStorage) lands in the vault's own entry, which the page cannot read (`SECRET_KEYS` does not name it), and the
 * page gets the entry without it.
 *
 * Synchronous IPC on purpose: the client reads its key synchronously in many places, and a handful of small values at start
 * costs nothing. `safeStorage` itself is only used asynchronously (30 December 2026; Electron 46 drops the synchronous
 * calls): the entries are decrypted once, before the window opens (secretsStore.ts). Without real encryption (Linux without a keyring falls back to "basic_text") `available` is false and the
 * client stays with localStorage: a plain file would be no better, and moving the key there would hide that.
 */
export async function openSecrets(userData: string): Promise<SecretsFile> {
  const file = join(userData, "secrets.json");
  // `isAsyncEncryptionAvailable` says true on a Linux without a keyring too; the backend's name tells.
  if (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text") return NO_STORE;
  if (!await safeStorage.isAsyncEncryptionAvailable().catch(() => false)) return NO_STORE;
  return openStore({
    read: () => {
      try { return readFileSync(file, "utf8"); } catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return null; throw err; }
    },
    write: (text) => {
      // Write the new file next to the old one, then swap: a crash mid-write never leaves half a key.
      writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    },
    keepCopy: () => copyFileSync(file, `${file}.unreadable-${Date.now()}`),
  }, {
    encrypt: (text) => safeStorage.encryptStringAsync(text),
    decrypt: (data) => safeStorage.decryptStringAsync(data),
    // Linux: "v10" is Chromium's fixed key, taken when the keyring named above did not answer; everywhere else it is the system's.
    protects: (encrypted) => process.platform !== "linux" || encrypted.subarray(0, 3).toString("latin1") !== "v10",
  });
}

export function handleSecrets(secrets: SecretsFile, vault: KeyVault | null, isClientFrame: (event: IpcMainEvent) => boolean): void {
  const allowed = new Set<string>(SECRET_KEYS);
  /** The entry as the page may have it: its seeds in the vault, where there is one. */
  const withoutSeeds = async (key: string, value: string): Promise<string> => {
    if (!vault) return value;
    const stripped = await takeSeeds(vault, key, value);
    if (stripped !== value && !await secrets.write(key, stripped)) console.warn(`secrets: ${key} not rewritten without its seeds`);
    return stripped;
  };

  // Every handler answers exactly once: Electron sends `returnValue` at its first assignment (a later one is lost), and a
  // sendSync without an answer would hang the page. So each computes its answer first, in the order the page asked; the
  // answer may come later than the handler's return, the page waits for it.
  const turn = inTurn();
  const answer = <T>(event: IpcMainEvent, none: T, run: () => Promise<T>) => {
    void turn(run).catch((err: unknown) => { console.warn("secrets:", err instanceof Error ? err.message : err); return none; }).then((value) => { event.returnValue = value; });
  };
  const get = async (key: string): Promise<string | null> => {
    const value = secrets.read(key);
    return value === null ? null : withoutSeeds(key, value);
  };
  const set = async (key: string, value: string | null): Promise<boolean> =>
    secrets.write(key, value === null || !vault ? value : await takeSeeds(vault, key, value));
  // Who asks is checked at once, before anything waits.
  const mayAsk = (event: IpcMainEvent, key: unknown): key is string => secrets.available && isClientFrame(event) && typeof key === "string" && allowed.has(key);
  ipcMain.on(IPC.secretsAvailable, (event) => { event.returnValue = secrets.available && isClientFrame(event); });
  ipcMain.on(IPC.secretsGet, (event, key: unknown) => {
    if (!mayAsk(event, key)) event.returnValue = null;
    else answer(event, null, () => get(key));
  });
  ipcMain.on(IPC.secretsSet, (event, key: unknown, value: unknown) => {
    if (!mayAsk(event, key) || (value !== null && typeof value !== "string")) event.returnValue = false;
    else answer(event, false, () => set(key, value));
  });
}
