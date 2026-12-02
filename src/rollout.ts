// Every Satee provider buckets the same way, so a targeting key gets the same variant in every language.

const encoder = new TextEncoder();

// The CBOR header of a text string of `length` UTF-8 bytes, in RFC 8949 core deterministic encoding.
function textHeader(length: number): number[] {
  if (length < 24) return [0x60 + length];
  if (length < 2 ** 8) return [0x78, length];
  if (length < 2 ** 16) return [0x79, length >>> 8, length & 0xff];
  return [0x7a, length >>> 24, (length >>> 16) & 0xff, (length >>> 8) & 0xff, length & 0xff];
}

/** The start of every bucketing input for one flag: a CBOR array of two items and the flag key. */
export function bucketingPrefix(flagKey: string): Uint8Array {
  const key = encoder.encode(flagKey);
  return Uint8Array.from([0x82, ...textHeader(key.length), ...key]);
}

/** The CBOR encoding of `[flagKey, targetingKey]`, given the flag's prefix. */
export function bucketingInput(prefix: Uint8Array, targetingKey: string): Uint8Array {
  const key = encoder.encode(targetingKey);
  const header = textHeader(key.length);
  const input = new Uint8Array(prefix.length + header.length + key.length);
  input.set(prefix);
  input.set(header, prefix.length);
  input.set(key, prefix.length + header.length);
  return input;
}

const rotl32 = (x: number, r: number) => (x << r) | (x >>> (32 - r));
const scramble = (k: number) => Math.imul(rotl32(Math.imul(k, 0xcc9e2d51), 15), 0x1b873593);

/** MurmurHash3 x86 32-bit with seed 0, as an unsigned integer. */
export function murmur3(bytes: Uint8Array): number {
  const byte = (i: number) => bytes[i] ?? 0;
  let h = 0;
  const tail = bytes.length - (bytes.length % 4);
  for (let i = 0; i < tail; i += 4) {
    h ^= scramble(byte(i) | (byte(i + 1) << 8) | (byte(i + 2) << 16) | (byte(i + 3) << 24));
    h = (Math.imul(rotl32(h, 13), 5) + 0xe6546b64) | 0;
  }
  let k = 0;
  for (let i = bytes.length - 1; i >= tail; i--) k = (k << 8) | byte(i);
  if (bytes.length > tail) h ^= scramble(k);
  h ^= bytes.length;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

// h * 100 stays below 2^39, so the float arithmetic is exact and the division floors exactly as a 32-bit shift would.
export const bucketOf = (hash: number) => Math.floor((hash * 100) / 2 ** 32);

export const isRolledOutTo = (prefix: Uint8Array, targetingKey: string, share: number) =>
  bucketOf(murmur3(bucketingInput(prefix, targetingKey))) < share;
