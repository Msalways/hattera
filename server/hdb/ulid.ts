// ULIDs (https://github.com/ulid/spec): 48 bits of milliseconds and 80 random
// bits in Crockford base32, so ids sort by creation time.
import { randomBytes } from "node:crypto";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function ulid(now: number = Date.now()): string {
  let time = "";
  let rest = Math.floor(now);
  for (let index = 0; index < 10; index += 1) {
    time = ALPHABET[rest % 32] + time;
    rest = Math.floor(rest / 32);
  }
  const bytes = randomBytes(16);
  let random = "";
  for (let index = 0; index < 16; index += 1) random += ALPHABET[bytes[index] % 32];
  return time + random;
}
