import { describe, expect, it } from "vitest";
import { RingBuffer } from "./ring-buffer.js";

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

describe("RingBuffer", () => {
  it.each([1, 2, 3, 5, 16, 17, 100, Infinity])(
    "matches a reference array across randomized push/shift/clear (capacity %s)",
    (capacity) => {
      const random = seededRandom(capacity === Infinity ? 991 : capacity * 7919);
      const ring = new RingBuffer<number>(capacity);
      const reference: number[] = [];
      let next = 0;

      for (let step = 0; step < 5_000; step += 1) {
        const roll = random();
        if (roll < 0.6) {
          const value = next;
          next += 1;
          const expectedEvicted = reference.length >= capacity ? reference.shift() : undefined;
          reference.push(value);
          expect(ring.push(value)).toBe(expectedEvicted);
        } else if (roll < 0.998) {
          expect(ring.shift()).toBe(reference.shift());
        } else {
          ring.clear();
          reference.length = 0;
        }
        expect(ring.length).toBe(reference.length);
        expect(ring.peek()).toBe(reference[0]);
      }
      expect(ring.toArray()).toEqual(reference);
    },
  );

  it("reports the requested capacity rather than the backing size", () => {
    expect(new RingBuffer<number>(5).capacity).toBe(5);
    expect(new RingBuffer<number>(Infinity).capacity).toBe(Infinity);
  });

  it.each([0, -1, Number.NaN, 0.5])("rejects capacity %s", (capacity) => {
    expect(() => new RingBuffer<number>(capacity)).toThrow("capacity must be >= 1");
  });
});
