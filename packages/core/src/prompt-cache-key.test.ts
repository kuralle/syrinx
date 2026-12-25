import { describe, expect, it } from "vitest";
import { boundPromptCacheKey } from "./index.js";

const LONG_KEY = `voice-session:${"3f2504e0-4f89-11d3-9a0c-0305e82c3301:".repeat(3)}`;

describe("boundPromptCacheKey", () => {
  it.each(["", "session-1", "x".repeat(64)])("keeps a key that already fits: %j", (key) => {
    expect(boundPromptCacheKey(key)).toBe(key);
  });

  it("shortens a long key to exactly the limit, keeping a readable prefix and a hex digest", () => {
    const bounded = boundPromptCacheKey(LONG_KEY);
    expect(bounded).toHaveLength(64);
    expect(bounded).toMatch(/-[0-9a-f]{16}$/);
    expect(LONG_KEY.startsWith(bounded.slice(0, 47))).toBe(true);
    expect(boundPromptCacheKey(LONG_KEY)).toBe(bounded);
  });

  it("honours a custom limit", () => {
    expect(boundPromptCacheKey(LONG_KEY, 32)).toHaveLength(32);
  });

  it("keeps keys apart when they differ only beyond the readable prefix", () => {
    const keys = Array.from({ length: 20_000 }, (_, index) => boundPromptCacheKey(`${LONG_KEY}${String(index)}`));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("never cuts a surrogate pair in half", () => {
    const bounded = boundPromptCacheKey(`${"a".repeat(46)}${"😀".repeat(20)}`);
    expect(bounded.length).toBeLessThanOrEqual(64);
    expect(bounded).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it.each([16, 0, 40.5])("rejects a limit of %d, which leaves no room for the digest", (maxLength) => {
    expect(() => boundPromptCacheKey(LONG_KEY, maxLength)).toThrow();
  });
});
