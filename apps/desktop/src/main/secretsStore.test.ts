import { describe, expect, it, vi } from "vitest";
import { inTurn, openStore, type StoreCipher } from "./secretsStore";

/** A cipher that marks its key: "<key>:<text>". `opens` = the keys it still decrypts with, the first encrypts. */
const cipher = (...opens: string[]): StoreCipher => ({
  encrypt: async (text) => { await Promise.resolve(); if (!opens[0]) throw new Error("locked"); return Buffer.from(`${opens[0]}:${text}`); },
  decrypt: async (data) => {
    const [, key, result] = /^(\w+):(.*)$/s.exec(data.toString())!;
    if (!opens.includes(key!)) throw new Error("other key");
    return { result: result!, shouldReEncrypt: key !== opens[0] };
  },
  protects: (data) => !data.toString().startsWith("fixed:"),
});
const enc = (key: string, text: string) => Buffer.from(`${key}:${text}`).toString("base64");
function disk(text: string | null = null) {
  const d = { text, writes: 0, copies: [] as (string | null)[], full: false, locked: false };
  return { d, file: {
    read: () => { if (d.locked) throw new Error("EBUSY"); return d.text; },
    write: (next: string) => { if (d.full) throw new Error("ENOSPC"); d.text = next; d.writes++; },
    keepCopy: () => { d.copies.push(d.text); },
  } };
}
const on = (d: { text: string | null }) => JSON.parse(d.text!) as Record<string, string>;
vi.spyOn(console, "warn").mockImplementation(() => undefined);

describe("the encrypted store", () => {
  it("keeps values across a start, encrypted, and deletes them", async () => {
    const { d, file } = disk();
    const store = await openStore(file, cipher("k"));
    expect(store.available).toBe(true);
    expect(d.writes).toBe(0);
    expect(await store.write("a", "one")).toBe(true);
    expect(await store.write("b", "zwei \u20ac\n")).toBe(true);
    expect(on(d)).toEqual({ a: enc("k", "one"), b: enc("k", "zwei \u20ac\n") });
    const again = await openStore(file, cipher("k"));
    expect([again.read("a"), again.read("b"), again.read("c")]).toEqual(["one", "zwei \u20ac\n", null]);
    expect(await again.write("a", null)).toBe(true);
    expect(again.read("a")).toBeNull();
    expect(Object.keys(on(d))).toEqual(["b"]);
    expect(d.copies).toEqual([]);
  });

  it("loses none of several writes at once, and the last one of an entry stands", async () => {
    const { d, file } = disk();
    const store = await openStore(file, cipher("k"));
    await Promise.all([...Array.from({ length: 20 }, (_, i) => store.write(`e${i}`, String(i))), store.write("e3", "last")]);
    expect(Object.keys(on(d))).toHaveLength(20);
    expect(on(d).e3).toBe(enc("k", "last"));
    expect(store.read("e3")).toBe("last");
  });

  it("answers false and keeps the old value when the disk or the size refuses, and works on afterwards", async () => {
    const { d, file } = disk();
    const store = await openStore(file, cipher("k"));
    await store.write("a", "one");
    d.full = true;
    expect(await store.write("a", "two")).toBe(false);
    expect(await store.write("a", null)).toBe(false);
    expect(store.read("a")).toBe("one");
    d.full = false;
    expect(await store.write("a", "x".repeat(1_000_001))).toBe(false);
    expect(await store.write("b", "three")).toBe(true);
    expect(on(d)).toEqual({ a: enc("k", "one"), b: enc("k", "three") });
  });

  it("keeps an entry it cannot decrypt, and copies the file once before one is replaced", async () => {
    const before = JSON.stringify({ a: enc("other", "one"), b: enc("k", "two"), c: enc("other", "three") });
    const { d, file } = disk(before);
    const store = await openStore(file, cipher("k"));
    expect([store.read("a"), store.unreadable("a"), store.read("b"), store.unreadable("b"), store.unreadable("none")]).toEqual([null, true, "two", false, false]);
    expect(d.writes).toBe(0);
    await store.write("b", "2");
    expect(on(d).a).toBe(enc("other", "one"));
    expect(d.copies).toEqual([]);
    expect(await store.write("a", "new")).toBe(true);
    expect(store.unreadable("a")).toBe(false);
    expect(d.copies).toHaveLength(1);
    expect((JSON.parse(d.copies[0]!) as Record<string, string>).a).toBe(enc("other", "one"));
    await store.write("a", "newer");
    expect(d.copies).toHaveLength(1);
  });

  it("copies a damaged file before the first write", async () => {
    for (const bad of ["{half", "[]", "null"]) {
      const { d, file } = disk(bad);
      const store = await openStore(file, cipher("k"));
      expect(store.available).toBe(true);
      await store.write("a", "one"); await store.write("b", "two");
      expect(d.copies).toEqual([bad]);
      expect(Object.keys(on(d))).toEqual(["a", "b"]);
    }
  });

  it("encrypts anew what the system's old key opened, in one write", async () => {
    const { d, file } = disk(JSON.stringify({ a: enc("old", "one"), b: enc("new", "two"), c: enc("gone", "x") }));
    const store = await openStore(file, cipher("new", "old"));
    expect([store.read("a"), store.read("b")]).toEqual(["one", "two"]);
    expect(on(d)).toEqual({ a: enc("new", "one"), b: enc("new", "two"), c: enc("gone", "x") });
    expect(d.writes).toBe(1);
  });

  it("is not available with a fixed key, a locked key store or a file that cannot be read, and leaves the file alone", async () => {
    const text = JSON.stringify({ a: enc("k", "one") });
    for (const [c, locked] of [[cipher("fixed", "k"), false], [cipher(), false], [cipher("k"), true]] as const) {
      const { d, file } = disk(text);
      d.locked = locked;
      const store = await openStore(file, c);
      expect([store.available, store.read("a"), await store.write("a", "two")]).toEqual([false, null, false]);
      expect([d.text, d.writes, d.copies.length]).toEqual([text, 0, 0]);
    }
  });
});

describe("one after another", () => {
  it("keeps the order and goes on after a failure", async () => {
    const turn = inTurn(), seen: string[] = [];
    const slow = turn(async () => { await new Promise((r) => setTimeout(r, 10)); seen.push("slow"); });
    const bad = turn(() => { throw new Error("no"); });
    const quick = turn(() => { seen.push("quick"); return 1; });
    await expect(bad).rejects.toThrow("no");
    expect(await quick).toBe(1);
    await slow;
    expect(seen).toEqual(["slow", "quick"]);
  });
});
