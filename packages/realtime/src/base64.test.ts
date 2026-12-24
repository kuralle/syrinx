// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import { base64ToBytes, bytesToBase64 } from "./base64.js";

describe("base64", () => {
  it("encodes and decodes known values", () => {
    expect(bytesToBase64(new Uint8Array([0, 1, 2, 3, 255, 128]))).toBe("AAECA/+A");
    expect(bytesToBase64(new Uint8Array([65, 66]))).toBe("QUI=");
    expect([...base64ToBytes("AAECA/+A")]).toEqual([0, 1, 2, 3, 255, 128]);
  });

  it("round-trips bytes, including a view that starts inside a larger buffer", () => {
    const backing = new Uint8Array(40_003);
    for (let i = 0; i < backing.length; i += 1) backing[i] = (i * 37 + 11) & 0xff;
    for (const [offset, length] of [[0, 0], [0, 1], [1, 2], [3, 160], [7, 4801], [1, 40_000]] as const) {
      const view = backing.subarray(offset, offset + length);
      expect([...base64ToBytes(bytesToBase64(view))]).toEqual([...view]);
    }
  });

  it("rejects input that is not base64 instead of decoding part of it", () => {
    for (const malformed of ["AAA!", "bad!data", "A", "AAAA=A", "A===", "ab-_"]) {
      expect(() => base64ToBytes(malformed), malformed).toThrow();
    }
  });

  it("accepts unpadded input and input with whitespace", () => {
    expect([...base64ToBytes("QUI")]).toEqual([65, 66]);
    expect([...base64ToBytes(" QUJD\n")]).toEqual([65, 66, 67]);
  });

  it("returns an array that owns its memory", () => {
    const decoded = base64ToBytes(bytesToBase64(new Uint8Array(160).fill(7)));
    expect(decoded.byteOffset).toBe(0);
    expect(decoded.buffer.byteLength).toBe(decoded.byteLength);
  });
});
