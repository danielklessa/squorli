/**
 * The logic of the encrypted store (secrets.ts), without Electron: the file and the cipher are given (tested).
 *
 * Electron's `safeStorage` only encrypts and decrypts asynchronously from version 46 on, while the client reads its secrets
 * synchronously. So every entry is decrypted once when the store opens and read from memory afterwards; a write encrypts,
 * swaps the file and only then answers true (the client deletes its own copy on that answer, identity.ts). Writes run one
 * after another: each stores the whole file, so two at once would lose one of them.
 *
 * An entry that cannot be decrypted (another user's or machine's file, a changed key store) reads as null, is named by
 * `unreadable`, keeps its place in the file, and before anything replaces it the file is copied once.
 */

/** Values in the clear on this side, every entry encrypted on the disk. */
export type SecretsFile = {
  readonly available: boolean;
  read(key: string): string | null;
  /** There is an entry, and it could not be decrypted. */
  unreadable(key: string): boolean;
  /** True once the value is on the disk. */
  write(key: string, value: string | null): Promise<boolean>;
};

export type StoreCipher = {
  encrypt(text: string): Promise<Buffer>;
  decrypt(data: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
  /** Whether what `encrypt` made is protected by a key of the system (secrets.ts: Linux without a keyring uses a fixed one). */
  protects(encrypted: Buffer): boolean;
};
export type StoreFile = {
  /** The file's text, null when there is none yet; throws when it is there and cannot be read. */
  read(): string | null;
  /** Replace the file as a whole. */
  write(text: string): void;
  /** Put a copy of the file next to it. */
  keepCopy(): void;
};

const VALUE_MAX = 1_000_000;
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
/** Without a cipher or a readable file: nothing is read and nothing written, the file stays as it is. */
export const NO_STORE: SecretsFile = { available: false, read: () => null, unreadable: () => false, write: async () => false };

/** Runs what it is given one after another, in the order of the calls; a failure does not stop the next. */
export function inTurn(): <T>(run: () => Promise<T> | T) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (run) => {
    const mine = last.then(run);
    last = mine.catch(() => undefined);
    return mine;
  };
}

export async function openStore(file: StoreFile, cipher: StoreCipher): Promise<SecretsFile> {
  let text: string | null;
  try {
    if (!cipher.protects(await cipher.encrypt("probe"))) return NO_STORE;
    text = file.read();
  } catch (err) { console.warn("secrets: not available:", messageOf(err)); return NO_STORE; }

  /** What the file holds, by entry; an entry this version cannot read stays in it. */
  let stored: Record<string, unknown> = {};
  const clear = new Map<string, string>();
  const unreadable = new Set<string>();
  let keepCopyFirst = false;
  if (text !== null) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
      stored = parsed as Record<string, unknown>;
    } catch { console.warn("secrets: the file is damaged"); keepCopyFirst = true; }
  }

  const save = (next: Record<string, unknown>) => {
    if (keepCopyFirst) { file.keepCopy(); keepCopyFirst = false; }
    file.write(JSON.stringify(next));
    stored = next;
  };

  const renewed: Record<string, string> = {};
  for (const [key, value] of Object.entries(stored)) {
    try {
      if (typeof value !== "string") throw new Error("not a string");
      const { result, shouldReEncrypt } = await cipher.decrypt(Buffer.from(value, "base64"));
      clear.set(key, result);
      // The system moved on to another key: store the entry under it while the old one still opens it.
      if (shouldReEncrypt) renewed[key] = (await cipher.encrypt(result)).toString("base64");
    } catch (err) { if (!clear.has(key)) { unreadable.add(key); console.warn(`secrets: ${key} not readable:`, messageOf(err)); } }
  }
  if (Object.keys(renewed).length) {
    try { save({ ...stored, ...renewed }); } catch (err) { console.warn("secrets: not encrypted anew:", messageOf(err)); }
  }

  const turn = inTurn();
  return {
    available: true,
    read: (key) => clear.get(key) ?? null,
    unreadable: (key) => unreadable.has(key),
    write: (key, value) => turn(async () => {
      if (value !== null && value.length > VALUE_MAX) return false;
      try {
        const next = { ...stored };
        if (value === null) delete next[key];
        else next[key] = (await cipher.encrypt(value)).toString("base64");
        if (unreadable.has(key)) keepCopyFirst = true;
        save(next);
        unreadable.delete(key);
        if (value === null) clear.delete(key); else clear.set(key, value);
        return true;
      } catch (err) { console.warn(`secrets: ${key} not written:`, messageOf(err)); return false; } // the client keeps its copy
    }),
  };
}
