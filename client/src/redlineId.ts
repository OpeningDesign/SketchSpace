/**
 * ULIDs for redlines.
 *
 * Minted in the browser, because that is where a redline begins - asking the
 * server for an id would put a round trip in the middle of drawing a stroke -
 * and minted as ULIDs rather than random ids because the id becomes a directory
 * name in the project repo. A ULID's first ten characters are its timestamp, so
 * `ls redlines/` comes out in the order the remarks were made, and `sort`
 * agrees. 80 bits of randomness after that is enough that two people drawing in
 * the same millisecond do not collide.
 *
 * Crockford's base32: no I, L, O or U, so an id read aloud or copied out of a
 * commit message does not turn into a different one.
 */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const encodeTime = (ms: number): string => {
  let out = "";
  let left = ms;
  for (let i = 0; i < 10; i++) {
    out = ALPHABET[left % 32] + out;
    left = Math.floor(left / 32);
  }
  return out;
};

const encodeRandom = (): string => {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const byte of bytes) {
    out += ALPHABET[byte % 32];
  }
  return out;
};

/** A new redline id: 26 characters, sortable by when it was made. */
export const newRedlineId = (): string => `${encodeTime(Date.now())}${encodeRandom()}`;

/**
 * Which of these ids was made first?
 *
 * ULIDs sort lexicographically by time, so this is a string comparison - which
 * is the whole reason for using them. Used when marks are grouped into one
 * remark and have to agree on an id: the oldest wins, so the choice does not
 * depend on selection order or on who grouped them.
 */
export const oldestRedlineId = (ids: readonly string[]): string | null =>
  ids.length === 0 ? null : [...ids].sort()[0]!;
