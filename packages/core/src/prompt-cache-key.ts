const DEFAULT_MAX_LENGTH = 64;
const DIGEST_LENGTH = 16;
const SUFFIX_LENGTH = DIGEST_LENGTH + 1;
const TRAILING_HIGH_SURROGATE = /[\uD800-\uDBFF]$/;

interface HashSeed {
  readonly offsetBasis: number;
  readonly prime: number;
}

const FNV_1A: HashSeed = { offsetBasis: 0x811c9dc5, prime: 0x01000193 };
const SECOND_HASH: HashSeed = { offsetBasis: 0x9747b28c, prime: 0x5bd1e995 };

export function boundPromptCacheKey(key: string, maxLength = DEFAULT_MAX_LENGTH): string {
  if (!Number.isInteger(maxLength) || maxLength < SUFFIX_LENGTH) {
    throw new Error(`boundPromptCacheKey maxLength must be an integer >= ${String(SUFFIX_LENGTH)}, got ${String(maxLength)}`);
  }
  if (key.length <= maxLength) return key;
  const prefix = key.slice(0, maxLength - SUFFIX_LENGTH).replace(TRAILING_HIGH_SURROGATE, "");
  return `${prefix}-${hashHex(key, FNV_1A)}${hashHex(key, SECOND_HASH)}`;
}

function hashHex(text: string, { offsetBasis, prime }: HashSeed): string {
  let hash = offsetBasis;
  for (const byte of new TextEncoder().encode(text)) {
    hash = Math.imul(hash ^ byte, prime);
  }
  return avalanche(hash).toString(16).padStart(8, "0");
}

function avalanche(hash: number): number {
  let mixed = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  mixed = Math.imul(mixed ^ (mixed >>> 13), 0xc2b2ae35);
  return (mixed ^ (mixed >>> 16)) >>> 0;
}
