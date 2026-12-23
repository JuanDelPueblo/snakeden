/** What a browser sends about a new passkey. Nothing here needs fractions, dates or endless lists. */
export type Cbor =
  number | string | boolean | null | Uint8Array | Cbor[] | Map<Cbor, Cbor>;

/** Two levels are enough for a passkey. A certificate next to it can have more. */
const deepest = 8;

/**
 * Reads one value from the start of the bytes, and says where it ends. Throws when they aren't right.
 * Whoever expects nothing behind the value has to look at the end.
 */
export function readCbor(bytes: Uint8Array): { value: Cbor; end: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;

  function take(count: number): number {
    const start = at;
    if (count > bytes.length - at) throw new CborError();
    at += count;
    return start;
  }

  /** The number behind the kind of a value: the value itself, or how long it is. */
  function readNumber(short: number): number {
    if (short < 24) return short;
    if (short === 24) return view.getUint8(take(1));
    if (short === 25) return view.getUint16(take(2));
    if (short === 26) return view.getUint32(take(4));
    if (short !== 27) throw new CborError();
    const long = Number(view.getBigUint64(take(8)));
    if (!Number.isSafeInteger(long)) throw new CborError();
    return long;
  }

  function read(depth: number): Cbor {
    if (depth > deepest) throw new CborError();
    const first = view.getUint8(take(1));
    const short = first & 31;
    switch (first >> 5) {
      case 0:
        return readNumber(short);
      case 1:
        return -1 - readNumber(short);
      case 2: {
        const length = readNumber(short);
        const start = take(length);
        return bytes.slice(start, start + length);
      }
      case 3: {
        const length = readNumber(short);
        const start = take(length);
        const text = bytes.subarray(start, start + length);
        return new TextDecoder("utf-8", { fatal: true }).decode(text);
      }
      case 4: {
        const list: Cbor[] = [];
        for (let left = readNumber(short); left > 0; left--) {
          list.push(read(depth + 1));
        }
        return list;
      }
      case 5: {
        const map = new Map<Cbor, Cbor>();
        for (let left = readNumber(short); left > 0; left--) {
          const key = read(depth + 1);
          // Two readers could disagree about which one counts.
          if (map.has(key)) throw new CborError();
          map.set(key, read(depth + 1));
        }
        return map;
      }
      default:
        if (first === 0xf4) return false;
        if (first === 0xf5) return true;
        if (first === 0xf6) return null;
        throw new CborError();
    }
  }

  return { value: read(0), end: at };
}

export class CborError extends Error {
  constructor() {
    super("This isn't CBOR that belongs to a passkey.");
  }
}
