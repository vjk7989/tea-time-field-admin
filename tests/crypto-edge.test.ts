// T3.0 edge cases: admin lib/crypto.ts (§2.8 phone crypto + maskPhone).
// Ported from the field T2.7 edge suite (decrypt hardening), plus admin-only checks:
// parity with the field copy, maskPhone leak-proofing, and vectors confined to tests/.
// Vectors are re-declared here on purpose so this file checks tests/crypto-vectors.ts
// rather than trusting it.
import { createCipheriv } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import * as cryptoModule from "@/lib/crypto";
import { decryptPhone, encryptPhone, maskPhone } from "@/lib/crypto";

const root = path.resolve(__dirname, "..");
const lf = (s: string) => s.replace(/\r\n/g, "\n");
const source = readFileSync(path.join(root, "lib/crypto.ts"), "utf8");

// Independent copies of the T2.7 vectors (§2.8). Test-only keys; not secrets.
const KEYS = { data: Buffer.alloc(32, 0x11), hash: Buffer.alloc(32, 0x22) };
const PHONE = "9845012345";
const V_TOKEN = "v1.MzMzMzMzMzMzMzMz.vbtmc_qjRx-GjYOMXvGYzUHzkGwF5E5Uwfo";
const V_HASH = "dbc6283f075eb0d009848b18541757ccb067cbba239eb3b180bfbdb06b7267c7";

const MASK_RE = /^\+91 •{6} \d{4}$/;
const DASH = "—";

const parts = (tok: string) => {
  const [v = "", iv = "", ct = ""] = tok.split(".");
  return { v, iv, ct };
};
const flip = (b64: string, i: number, mask = 0x01) => {
  const buf = Buffer.from(b64, "base64url");
  buf[i] = (buf[i] ?? 0) ^ mask;
  return buf.toString("base64url");
};
// Seeded PRNG (mulberry32) so fuzz failures are reproducible.
const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const isSubsequence = (needle: string, hay: string) => {
  let j = 0;
  for (const ch of hay) if (j < needle.length && ch === needle[j]) j++;
  return j === needle.length;
};

const spies: ReturnType<typeof vi.spyOn>[] = [];
const watchConsole = () => {
  for (const m of ["log", "info", "warn", "error", "debug", "trace"] as const) {
    spies.push(vi.spyOn(console, m).mockImplementation(() => {}));
  }
};
afterEach(() => {
  for (const s of spies) {
    expect(s).not.toHaveBeenCalled();
    s.mockRestore();
  }
  spies.length = 0;
});

describe("module surface (vectors live only in tests/)", () => {
  it("lib/crypto.ts exports exactly the four §2.8 functions plus maskPhone", () => {
    expect(Object.keys(cryptoModule).sort()).toEqual([
      "decryptPhone",
      "encryptPhone",
      "maskPhone",
      "normalizePhone",
      "phoneHash",
    ]);
  });
  it.each(["TEST_KEYS", "VECTOR_PHONE", "VECTOR_TOKEN", "VECTOR_HASH"])(
    "lib/crypto.ts does not export or declare %s",
    (name) => {
      expect(name in cryptoModule).toBe(false);
      expect(source).not.toMatch(new RegExp(`\\b${name}\\b`));
    },
  );
  it("lib/crypto.ts holds no fixed key material and does not import tests/", () => {
    expect(source).not.toMatch(/Buffer\.alloc\(/);
    expect(source).not.toContain(V_TOKEN);
    expect(source).not.toContain(V_HASH);
    expect(source).not.toMatch(/from\s+["'][^"']*tests\//);
    expect(source).not.toMatch(/crypto-vectors/);
  });
  it("no file outside tests/ contains the vectors or imports crypto-vectors", () => {
    const skip = new Set(["node_modules", ".next", ".git", "tests", "coverage", "playwright-report", "test-results"]);
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (skip.has(name)) continue;
        const full = path.join(dir, name);
        const st = statSync(full);
        if (st.isDirectory()) walk(full);
        else if (/\.(ts|tsx|js|mjs|cjs|json|sql)$/.test(name) && st.size < 2_000_000) {
          const text = readFileSync(full, "utf8");
          if (
            text.includes(V_TOKEN) ||
            text.includes(V_HASH) ||
            /\b(TEST_KEYS|VECTOR_TOKEN|VECTOR_HASH|VECTOR_PHONE)\b/.test(text) ||
            /crypto-vectors/.test(text)
          ) {
            offenders.push(path.relative(root, full));
          }
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
  it("tests/crypto-vectors.ts exists and holds the same vectors as field T2.7", async () => {
    const file = path.join(root, "tests/crypto-vectors.ts");
    expect(existsSync(file)).toBe(true);
    const vectors = (await import(/* @vite-ignore */ file)) as Record<string, unknown>;
    expect(vectors.VECTOR_PHONE).toBe(PHONE);
    expect(vectors.VECTOR_TOKEN).toBe(V_TOKEN);
    expect(vectors.VECTOR_HASH).toBe(V_HASH);
    const keys = vectors.TEST_KEYS as { data: Buffer; hash: Buffer };
    expect(Buffer.compare(keys.data, KEYS.data)).toBe(0);
    expect(Buffer.compare(keys.hash, KEYS.hash)).toBe(0);
  });
  it("VECTOR_TOKEN is reproducible from AES-256-GCM with IV 0x33x12 and decrypts here", () => {
    const ivb = Buffer.alloc(12, 0x33);
    const c = createCipheriv("aes-256-gcm", KEYS.data, ivb);
    const body = Buffer.concat([c.update(PHONE, "utf8"), c.final(), c.getAuthTag()]);
    expect(`v1.${ivb.toString("base64url")}.${body.toString("base64url")}`).toBe(V_TOKEN);
    expect(decryptPhone(V_TOKEN, KEYS.data)).toBe(PHONE);
  });
});

describe("module hygiene", () => {
  it('has import "server-only" as its first statement', () => {
    const firstCode = source
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith("//"));
    expect(firstCode).toMatch(/^import\s+["']server-only["'];?$/);
  });
  it("has no console usage", () => {
    expect(source).not.toMatch(/\bconsole\s*[.[]/);
  });
  it("reads no environment (process.env / import.meta.env / env())", () => {
    expect(source).not.toMatch(/process\s*\.\s*env/);
    expect(source).not.toMatch(/import\.meta\.env/);
    expect(source).not.toMatch(/from\s+["'](@\/lib\/env|\.\/env)["']/);
  });
});

describe("parity with field lib/crypto.ts (§2.8: identical copy that adds maskPhone)", () => {
  // Lane worktree first, then the main field checkout. Compared LF-normalised.
  const candidates = ["tea-time-field-user-d", "tea-time-field-user"].map((d) =>
    path.resolve(root, "..", d, "lib", "crypto.ts"),
  );
  const sibling = candidates.find((p) => existsSync(p));
  const stripMask = (s: string) =>
    lf(s).replace(/\n*export function maskPhone\([\s\S]*?\n\}\n?/, "\n").replace(/\n+$/, "\n");

  it.skipIf(!sibling)(
    `admin lib/crypto.ts minus maskPhone equals field lib/crypto.ts (${sibling ?? "SKIPPED: no field sibling checkout found at ../tea-time-field-user-d or ../tea-time-field-user"})`,
    () => {
      const field = readFileSync(sibling as string, "utf8");
      expect(lf(field)).not.toMatch(/maskPhone/);
      expect(stripMask(source)).toBe(lf(field).replace(/\n+$/, "\n"));
    },
  );
  it.skipIf(!sibling)("maskPhone is the only addition (appended after phoneHash)", () => {
    const admin = lf(source);
    expect(admin).toMatch(/^export \{ normalizePhone \};$/m); // re-exported from lib/phone.ts, as in the field copy
    expect(admin.match(/export function \w+/g)).toEqual([
      "export function encryptPhone",
      "export function decryptPhone",
      "export function phoneHash",
      "export function maskPhone",
    ]);
  });
});

describe("decryptPhone: returns null, never throws, never leaks", () => {
  const k = KEYS.data;
  const tok = encryptPhone(PHONE, k);
  const { v, iv, ct } = parts(tok);
  const ctLen = Buffer.from(ct, "base64url").length;
  const expectNull = (input: unknown, key: Buffer = k) => {
    let out: unknown = "unset";
    expect(() => {
      out = decryptPhone(input as string, key);
    }).not.toThrow();
    expect(out).toBeNull();
  };

  it("sanity: the untampered token round-trips", () => {
    watchConsole();
    expect(decryptPhone(tok, k)).toBe(PHONE);
  });
  it("tampered ciphertext: flipping each ciphertext byte → null", () => {
    watchConsole();
    for (let i = 0; i < ctLen - 16; i++) expectNull(`${v}.${iv}.${flip(ct, i)}`);
  });
  it("tampered tag: flipping each of the 16 tag bytes → null", () => {
    watchConsole();
    for (let i = ctLen - 16; i < ctLen; i++) expectNull(`${v}.${iv}.${flip(ct, i)}`);
  });
  it("tampered with the high bit (0x80) at each ciphertext+tag position → null", () => {
    watchConsole();
    for (let i = 0; i < ctLen; i++) expectNull(`${v}.${iv}.${flip(ct, i, 0x80)}`);
  });
  it("tampered IV: flipping each of the 12 IV bytes → null", () => {
    watchConsole();
    for (let i = 0; i < 12; i++) expectNull(`${v}.${flip(iv, i)}.${ct}`);
  });
  it("tampered VECTOR_TOKEN: flipping every byte of iv and body → null", () => {
    watchConsole();
    const p = parts(V_TOKEN);
    for (let i = 0; i < 12; i++) expectNull(`v1.${flip(p.iv, i)}.${p.ct}`);
    const n = Buffer.from(p.ct, "base64url").length;
    for (let i = 0; i < n; i++) expectNull(`v1.${p.iv}.${flip(p.ct, i)}`);
  });
  it("truncated tag, dropped byte, appended byte, tag-only, short tag → null", () => {
    watchConsole();
    const raw = Buffer.from(ct, "base64url");
    expectNull(`${v}.${iv}.${raw.subarray(0, raw.length - 1).toString("base64url")}`);
    expectNull(`${v}.${iv}.${raw.subarray(1).toString("base64url")}`);
    expectNull(`${v}.${iv}.${Buffer.concat([raw, Buffer.from([0])]).toString("base64url")}`);
    expectNull(`${v}.${iv}.${raw.subarray(0, 16).toString("base64url")}`);
    expectNull(`${v}.${iv}.${raw.subarray(0, 15).toString("base64url")}`);
  });
  it("IV of wrong length (0, 11, 13, 16 bytes) → null", () => {
    watchConsole();
    for (const n of [0, 11, 13, 16]) expectNull(`${v}.${Buffer.alloc(n, 0x33).toString("base64url")}.${ct}`);
  });
  it("swapped IV and ciphertext parts → null", () => {
    watchConsole();
    expectNull(`${v}.${ct}.${iv}`);
  });
  it("splicing the IV from another token → null", () => {
    watchConsole();
    const other = parts(encryptPhone(PHONE, k));
    expectNull(`${v}.${other.iv}.${ct}`);
  });
  it("wrong key (hash key, zero key, one-bit-off key) → null", () => {
    watchConsole();
    expectNull(tok, KEYS.hash);
    expectNull(tok, Buffer.alloc(32, 0));
    const near = Buffer.from(k);
    near[31] = (near[31] ?? 0) ^ 1;
    expectNull(tok, near);
    expectNull(V_TOKEN, KEYS.hash);
  });
  it("wrong-length key at decrypt (0, 16, 31, 33, 64 bytes) → null, not a throw", () => {
    watchConsole();
    for (const n of [0, 16, 31, 33, 64]) expectNull(tok, Buffer.alloc(n, 0x11));
  });
  it.each([
    [null, "null key"],
    [undefined, "undefined key"],
    ["11".repeat(32), "hex string key"],
  ])("non-Buffer key (%s) → null, not a throw", (key, label) => {
    watchConsole();
    // Called directly: expectNull's default parameter would replace an undefined key.
    let out: unknown = "unset";
    expect(() => {
      out = decryptPhone(tok, key as unknown as Buffer);
    }).not.toThrow();
    expect(out, label).toBeNull();
  });
  it.each(["v2", "V1", "v0", "v", "", " v1", "v1 ", "v10", "1"])("wrong version prefix %j → null", (pre) => {
    watchConsole();
    expectNull(`${pre}.${iv}.${ct}`);
  });
  it.each([
    ["only version", "v1"],
    ["version and dot", "v1."],
    ["version and iv", `v1.${"A".repeat(16)}`],
    ["missing ct", `v1.${"A".repeat(16)}.`],
    ["missing iv", "v1..AAAA"],
    ["two dots only", ".."],
    ["one dot", "."],
  ])("missing parts (%s) → null", (_label, t) => {
    watchConsole();
    expectNull(t);
  });
  it("missing parts derived from a real token → null", () => {
    watchConsole();
    expectNull(`${v}.${iv}`);
    expectNull(`${v}.${iv}.`);
    expectNull(`${v}..${ct}`);
    expectNull(`.${iv}.${ct}`);
    expectNull(`${iv}.${ct}`);
  });
  it("extra parts (trailing dot, fourth segment, leading dot, double dot) → null", () => {
    watchConsole();
    expectNull(`${tok}.`);
    expectNull(`${tok}.AAAA`);
    expectNull(`${tok}.${ct}`);
    expectNull(`.${tok}`);
    expectNull(`${v}.${iv}..${ct}`);
  });
  it("empty and whitespace strings → null", () => {
    watchConsole();
    expectNull("");
    expectNull(" ");
    expectNull("\n");
  });
  it("surrounding whitespace on a valid token → null", () => {
    watchConsole();
    expectNull(` ${tok}`);
    expectNull(`${tok}\n`);
    expectNull(`${tok}\r\n`);
  });
  it("non-base64url characters in a segment are rejected (strict charset)", () => {
    watchConsole();
    // Node's base64url decoder silently skips invalid characters; a strict check must reject them.
    expectNull(`${v}.${iv.slice(0, 4)}!${iv.slice(4)}.${ct}`);
    expectNull(`${v}.${iv}.${ct.slice(0, 4)}*${ct.slice(4)}`);
    expectNull(`${v}.${iv}==.${ct}`);
    expectNull(`${v}.${iv}.${ct}=`);
    expectNull(`${v}.${iv.slice(0, 8)} ${iv.slice(8)}.${ct}`);
    expectNull(`${v}.${iv.replace(/[A-Za-z]/, "+")}.${ct}`);
    expectNull(`${v}.${iv}.${ct.replace(/[A-Za-z]/, "/")}`);
    expectNull(`${v}.${iv}.${ct}\u0000`);
    expectNull(`${v}.${iv}.${ct}​`);
    expectNull(`${v}.${iv}.‮${ct}`);
  });
  it("1 MB strings → null quickly", () => {
    watchConsole();
    const mb = 1024 * 1024;
    const t0 = Date.now();
    expectNull("A".repeat(mb));
    expectNull(`v1.${"A".repeat(mb)}.${ct}`);
    expectNull(`v1.${iv}.${"A".repeat(mb)}`);
    expectNull(".".repeat(mb));
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  it.each([
    [null, "null"],
    [undefined, "undefined"],
    [12345, "number"],
    [{}, "object"],
    [{ split: () => ["v1", iv, ct] }, "object with split"],
    [[tok], "array of a valid token"],
    [Buffer.from(tok), "Buffer of a valid token"],
    [new String(tok), "String wrapper of a valid token"],
    [true, "boolean"],
  ])("non-string token (%s) → null", (input, label) => {
    watchConsole();
    expectNull(input);
    expect(decryptPhone(input as string, KEYS.data), label).toBeNull();
  });
  it("failure results never contain the plaintext or key", () => {
    watchConsole();
    const out = decryptPhone(`${v}.${iv}.${flip(ct, 0)}`, k);
    expect(String(out)).not.toContain(PHONE);
    expect(String(out)).not.toContain(k.toString("hex"));
  });
});

describe("maskPhone: AC 3 — shows only the last 4 digits", () => {
  it('AC example: "9845012345" → "+91 •••••• 2345"', () => {
    watchConsole();
    expect(maskPhone(PHONE)).toBe("+91 •••••• 2345");
  });
  it("output is exactly 15 visible characters (code units, code points, graphemes)", () => {
    const out = maskPhone(PHONE);
    expect(out).toHaveLength(15);
    expect(Array.from(out)).toHaveLength(15);
    const seg = new Intl.Segmenter("en", { granularity: "grapheme" });
    expect(Array.from(seg.segment(out))).toHaveLength(15);
    // No invisible format characters (bidi controls, zero-width joiners, BOM).
    expect(out).not.toMatch(/\p{Cf}/u);
  });
  it("uses U+2022 BULLET six times and plain ASCII spaces", () => {
    const out = maskPhone(PHONE);
    expect(out.slice(4, 10)).toBe("•".repeat(6));
    expect(out[3]).toBe(" ");
    expect(out[10]).toBe(" ");
    expect(out).not.toMatch(/[   ]/);
  });
  it("boundary phones 6000000000 and 9999999999", () => {
    expect(maskPhone("6000000000")).toBe("+91 •••••• 0000");
    expect(maskPhone("9999999999")).toBe("+91 •••••• 9999");
  });
  it("fuzz: 1000 random 10-digit phones never reveal the first 6 digits", () => {
    watchConsole();
    const r = rng(0x7ea7);
    for (let n = 0; n < 1000; n++) {
      let p = String(6 + Math.floor(r() * 4));
      for (let i = 0; i < 9; i++) p += String(Math.floor(r() * 10));
      const out = maskPhone(p);
      expect(out, p).toMatch(MASK_RE);
      expect(out.slice(-4), p).toBe(p.slice(-4));
      const first6 = p.slice(0, 6);
      expect(out, p).not.toContain(first6);
      // Ignoring the fixed "+91 " prefix, the masked part holds exactly the last 4 digits,
      // so the first 6 can never appear in order there.
      const maskedPart = out.slice(4);
      expect(maskedPart.replace(/\D/g, ""), p).toBe(p.slice(-4));
      expect(isSubsequence(first6, maskedPart), p).toBe(false);
      // Nothing from positions 1..6 appears in the masked part outside the last-4 window.
      expect(maskedPart.slice(0, 7), p).toBe("•".repeat(6) + " ");
    }
  });
  it("fuzz: 1000 random strings → either a dash or a mask of that string's last 4 digits", () => {
    const r = rng(0xbeef);
    const alphabet = "0123456789+- ()•‮‏٩०９aZ.\n\t";
    for (let n = 0; n < 1000; n++) {
      const len = Math.floor(r() * 16);
      let s = "";
      for (let i = 0; i < len; i++) s += alphabet[Math.floor(r() * alphabet.length)];
      const out = maskPhone(s);
      if (out === DASH) continue;
      expect(out, JSON.stringify(s)).toMatch(MASK_RE);
      expect(s, JSON.stringify(s)).toMatch(/^\d{10}$/);
      expect(out.slice(-4)).toBe(s.slice(-4));
    }
  });
});

describe("maskPhone: '—' for null / malformed", () => {
  it.each([
    [null, "null"],
    ["", "empty"],
    [" ", "space"],
    ["123", "3 digits"],
    ["984501234", "9 digits"],
    ["98450123456", "11 digits"],
    ["919845012345", "12 digits with 91"],
    ["+919845012345", "+91 compact"],
    ["+91 98450 12345", "+91 formatted"],
    ["09845012345", "leading 0, 11 digits"],
    ["98450 12345", "internal space"],
    [" 9845012345", "leading space"],
    ["9845012345 ", "trailing space"],
    ["9845012345\n", "trailing newline"],
    ["\n9845012345", "leading newline"],
    ["98450-12345", "dash"],
    ["98450a2345", "letter"],
    ["abcdefghij", "all letters"],
    ["+91 •••••• 2345", "an already-masked value"],
    [DASH, "the dash itself"],
  ])("%j (%s) → '—'", (v, label) => {
    watchConsole();
    expect(maskPhone(v), label).toBe(DASH);
  });
  it.each([
    [undefined, "undefined"],
    [9845012345, "number"],
    [9845012345n, "bigint"],
    [{ toString: () => "9845012345" }, "object with toString"],
    [["9845012345"], "array"],
    [new String("9845012345"), "String wrapper"],
    [Buffer.from("9845012345"), "Buffer"],
    [true, "boolean"],
  ])("non-string %s → '—' without throwing", (v, label) => {
    watchConsole();
    let out: unknown;
    expect(() => {
      out = maskPhone(v as unknown as string);
    }).not.toThrow();
    expect(out, label).toBe(DASH);
  });
  it("the dash is exactly one U+2014 EM DASH", () => {
    expect(maskPhone(null)).toBe("—");
    expect(maskPhone(null)).toHaveLength(1);
  });
  // §2.8: a normalised phone matches ^[6-9]\d{9}$, so 10 digits that could never come out of
  // normalizePhone/encryptPhone are malformed. maskPhone currently accepts any \d{10}.
  it.each([
    ["0000000000", "all zeros"],
    ["0123456789", "leading 0"],
    ["1845012345", "leading 1"],
    ["5845012345", "leading 5"],
  ])("10 digits that are not a §2.8 phone (%s, %s) → '—'", (v, label) => {
    expect(maskPhone(v), label).toBe(DASH);
  });
  it("1 MB string → '—' quickly", () => {
    const t0 = Date.now();
    expect(maskPhone("9".repeat(1024 * 1024))).toBe(DASH);
    expect(maskPhone(`${"9".repeat(1024 * 1024)}9845012345`)).toBe(DASH);
    expect(Date.now() - t0).toBeLessThan(500);
  });
});

describe("maskPhone: unicode / RTL safety", () => {
  it.each([
    ["٩٨٤٥٠١٢٣٤٥", "Arabic-Indic digits"],
    ["۹۸۴۵۰۱۲۳۴۵", "Persian digits"],
    ["९८४५०१२३४५", "Devanagari digits"],
    ["９８４５０１２３４５", "full-width digits"],
    ["‮9845012345", "RLO prefix"],
    ["9845012345‬", "PDF suffix"],
    ["‏9845012345", "RLM prefix"],
    ["98450​12345", "zero-width space inside"],
    ["﻿9845012345", "BOM prefix"],
    ["9845012345́", "combining accent on last digit"],
    ["984501234\u{1d7d7}", "mathematical bold digit 9"],
    ["98450123\ud83d", "lone surrogate"],
    ["⁦984501234⁩", "isolate wrapping 9 digits"],
  ])("%j (%s) → '—'", (v, label) => {
    watchConsole();
    expect(maskPhone(v), label).toBe(DASH);
  });
  it("output never carries bidi controls even when rendered next to RTL text", () => {
    const out = maskPhone(PHONE);
    expect(out).not.toMatch(/[‎‏‪-‮⁦-⁩]/);
    expect(out.startsWith("+91 ")).toBe(true);
  });
});

describe("maskPhone ∘ decryptPhone (admin display pipeline)", () => {
  it("VECTOR_TOKEN → decrypt → mask shows only 2345", () => {
    watchConsole();
    const out = maskPhone(decryptPhone(V_TOKEN, KEYS.data));
    expect(out).toBe("+91 •••••• 2345");
    expect(out).not.toContain("984501");
  });
  it("decrypt() → null (tampered, wrong key, garbage) is masked as '—' without throwing", () => {
    watchConsole();
    const p = parts(V_TOKEN);
    const bad = [
      `v1.${p.iv}.${flip(p.ct, 0)}`,
      `v1.${flip(p.iv, 0)}.${p.ct}`,
      "",
      "v1..",
      "not-a-token",
    ];
    for (const t of bad) {
      const d = decryptPhone(t, KEYS.data);
      expect(d).toBeNull();
      expect(maskPhone(d)).toBe(DASH);
    }
    expect(maskPhone(decryptPhone(V_TOKEN, KEYS.hash))).toBe(DASH);
    expect(maskPhone(decryptPhone(null as unknown as string, KEYS.data))).toBe(DASH);
  });
  it("round-trip of 200 random phones masks to their last 4 digits", () => {
    const r = rng(42);
    for (let n = 0; n < 200; n++) {
      let p = String(6 + Math.floor(r() * 4));
      for (let i = 0; i < 9; i++) p += String(Math.floor(r() * 10));
      const out = maskPhone(decryptPhone(encryptPhone(p, KEYS.data), KEYS.data));
      expect(out).toBe(`+91 ${"•".repeat(6)} ${p.slice(-4)}`);
    }
  });
});
