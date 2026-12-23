/**
 * The parts of Bun that the den uses, for a browser. `scripts/build-demo.ts` puts this and its neighbours in
 * the place of Bun and Node, so that the demo runs the den itself and not a copy of it.
 */
import { sha1 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { Buffer } from "./buffer.ts";

class CryptoHasher {
  private readonly hash;

  constructor(kind: "sha1" | "sha256") {
    this.hash = { sha1, sha256 }[kind].create();
  }

  update(data: string | Uint8Array): this {
    this.hash.update(Buffer.from(data as string));
    return this;
  }

  digest(encoding: "hex" | "base64url"): string {
    return Buffer.from(this.hash.digest()).toString(encoding);
  }
}

/** Sorts by time, like the real one. Two of the same millisecond keep their order too. */
let lastTime = 0;
let lastCount = 0;
function randomUUIDv7(_ = "hex", at = Date.now()): string {
  lastCount = at === lastTime ? lastCount + 1 : 0;
  lastTime = at;
  const time = at.toString(16).padStart(12, "0");
  const count = lastCount.toString(16).padStart(3, "0");
  const rest = crypto.randomUUID().slice(19);
  return `${time.slice(0, 8)}-${time.slice(8)}-7${count}-${rest}`;
}

function deepEquals(one: unknown, other: unknown): boolean {
  if (Object.is(one, other)) return true;
  if (typeof one !== "object" || typeof other !== "object") return false;
  if (!one || !other || Array.isArray(one) !== Array.isArray(other)) {
    return false;
  }
  const [a, b] = [one, other].map((all) =>
    Object.entries(all).filter(([, value]) => value !== undefined),
  ) as [[string, unknown][], [string, unknown][]];
  return (
    a.length === b.length &&
    a.every(([key, value]) =>
      deepEquals(value, (other as Record<string, unknown>)[key]),
    )
  );
}

/** Whether each of the five fields is in its range. The real one also finds days that never come. */
function parseCron(text: string): Date | null {
  const ranges = [59, 23, 31, 12, 7];
  const fields = text.trim().toUpperCase().split(/\s+/);
  const isRight = (field: string, most: number) =>
    field.split(",").every((part) => {
      const [, from, to, step] =
        /^(\*|\d+|[A-Z]{3})(?:-(\d+|[A-Z]{3}))?(?:\/(\d+))?$/.exec(part) ?? [];
      return (
        from !== undefined &&
        step !== "0" &&
        [from, to].every((one) => !(Number(one) > most))
      );
    });
  const isTime =
    fields.length === 5 &&
    fields.every((field, index) => isRight(field, ranges[index]!));
  if (!isTime) throw new Error("This isn't a schedule.");
  return new Date();
}

type Fetch = (request: Request, server: unknown) => Response;
type Line = { data: unknown; send: (data: string | Uint8Array) => void };

/** What the den listens with. Nothing reaches it from outside of the page. */
export type Served = {
  answer: Fetch;
  lines: {
    open: (line: Line) => void;
    message: (line: Line, data: string | Buffer) => void;
    close: (line: Line, code: number, reason: string) => void;
  };
};
let served: Served | undefined;
export const readServed = (): Served | undefined => served;

function serve({
  routes,
  websocket,
}: {
  routes: Record<string, Fetch>;
  websocket: Served["lines"];
}) {
  served = { answer: routes["/api/*"]!, lines: websocket };
  return {
    async stop() {
      served = undefined;
    },
  };
}

const randomBytes = (length: number) =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(length)));

/** Browsers have it only at an address with https, and the demo works at any. */
crypto.randomUUID ??= () => {
  const bytes = randomBytes(16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return bytes
    .toString("hex")
    .replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, "$1-$2-$3-$4-$5") as ReturnType<
    Crypto["randomUUID"]
  >;
};

/** The den asks the entries of a map without making a list first. Not every browser can do that yet. */
const iterators = Object.getPrototypeOf(
  Object.getPrototypeOf([].values()),
) as Record<string, unknown>;
for (const name of ["find", "flatMap", "some"] as const) {
  iterators[name] ??= function (
    this: Iterable<unknown>,
    work: (one: unknown) => unknown,
  ) {
    // One of three, and all of them take the same.
    return [...this][name as "some"](work);
  };
}

Object.assign(globalThis, {
  Buffer,
  Bun: {
    CryptoHasher,
    TOML: {
      parse(text: string) {
        // The real one gives plain objects, which the checks of the config compare with others.
        return structuredClone(parseToml(text));
      },
    },
    YAML: { parse: (text: string) => parseYaml(text) as unknown },
    cron: { parse: parseCron },
    deepEquals,
    inspect: (error: unknown) =>
      error instanceof Error ? (error.stack ?? String(error)) : String(error),
    /** Nobody ever logs in with it, because the app that gets it doesn't exist. */
    password: {
      hash: async (_: string, { algorithm }: { algorithm: string }) =>
        `$${algorithm}$demo$${crypto.randomUUID()}`,
    },
    randomUUIDv7,
    serve,
    sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
  },
});
