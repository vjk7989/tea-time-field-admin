import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { decryptPhone, encryptPhone, maskPhone, phoneHash } from "@/lib/crypto";
import { TEST_KEYS, VECTOR_HASH, VECTOR_PHONE, VECTOR_TOKEN } from "./crypto-vectors";

describe("cross-repo vectors", () => {
  it("field VECTOR_TOKEN decrypts to VECTOR_PHONE", () => {
    expect(decryptPhone(VECTOR_TOKEN, TEST_KEYS.data)).toBe(VECTOR_PHONE);
  });
  it("hash matches VECTOR_HASH", () => {
    expect(phoneHash(VECTOR_PHONE, TEST_KEYS.hash)).toBe(VECTOR_HASH);
  });
  it("round-trips", () => {
    expect(decryptPhone(encryptPhone(VECTOR_PHONE, TEST_KEYS.data), TEST_KEYS.data)).toBe(VECTOR_PHONE);
  });
});

describe("decryptPhone returns null on bad input", () => {
  const [v, iv, ct] = VECTOR_TOKEN.split(".") as [string, string, string];
  const flipped = Buffer.from(ct, "base64url");
  flipped[0] = flipped[0]! ^ 1;
  it.each([
    ["flipped bit", `${v}.${iv}.${flipped.toString("base64url")}`],
    ["v2", `v2.${iv}.${ct}`],
    ["missing part", `${v}.${iv}`],
    ["extra part", `${VECTOR_TOKEN}.x`],
    ["bad charset", `${v}.${iv}.${ct}!`],
    ["short iv", `${v}.AAAA.${ct}`],
    ["empty", ""],
    ["non-string", 5 as unknown as string],
  ])("%s", (_n, tok) => {
    expect(decryptPhone(tok, TEST_KEYS.data)).toBeNull();
  });
  it("wrong key", () => {
    expect(decryptPhone(VECTOR_TOKEN, TEST_KEYS.hash)).toBeNull();
  });
  it("bad key length does not throw", () => {
    expect(decryptPhone(VECTOR_TOKEN, Buffer.alloc(5))).toBeNull();
  });
});

describe("maskPhone", () => {
  it("shows only the last 4 digits", () => {
    expect(maskPhone("9845012345")).toBe("+91 •••••• 2345");
    expect(maskPhone("9845012345")).not.toContain("98450");
  });
  it.each([null, "", "123", "98450123456", "abcdefghij"])("%s -> dash", (v) => {
    expect(maskPhone(v)).toBe("—");
  });
});
