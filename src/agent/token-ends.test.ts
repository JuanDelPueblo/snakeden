import { afterEach, beforeEach, expect, test } from "bun:test";
import { TokenEnds, type TokenEndsOptions } from "./token-ends.ts";

const toml = (host: string) =>
  `[[registry]]\nhost = "${host}"\nuser = "example"\n`;
const header = (date: Date) =>
  `${date.toISOString().slice(0, 19).replace("T", " ")} UTC`;

let base = 0;
/** GitHub's header has whole seconds, so compare against one fixed second. */
const at = (days: number) => new Date(base + days * 86_400_000);

let server: Bun.Server<undefined>;
let asked: string[];
/** What GitHub says about each token. */
let known: Map<string, Date | "no end" | "ended">;
let files: { toml: string; secrets: Record<string, string> };
let changes: number;
let make: (more?: Partial<TokenEndsOptions>) => TokenEnds;
let ends: TokenEnds;

beforeEach(() => {
  base = Math.floor(Date.now() / 1000) * 1000;
  asked = [];
  changes = 0;
  known = new Map([["first", at(10)]]);
  files = {
    toml: toml("ghcr.io"),
    secrets: { REGISTRY_PASSWORD_GHCR_IO: "first" },
  };
  server = Bun.serve({
    ...{ port: 0, hostname: "127.0.0.1" },
    fetch(request) {
      const token = request.headers.get("authorization")!.slice(7);
      asked.push(`${new URL(request.url).pathname} ${token}`);
      const end = known.get(token);
      if (end === "ended") return Response.json({}, { status: 401 });
      return Response.json(
        {},
        {
          headers:
            end instanceof Date
              ? { "github-authentication-token-expiration": header(end) }
              : {},
        },
      );
    },
  });
  make = (more) =>
    new TokenEnds({
      readFiles: async () => files,
      changed: () => changes++,
      api: `http://127.0.0.1:${server.port}`,
      ...more,
    });
  ends = make();
});
afterEach(() => server.stop(true));

test("a machine knows when its token for images ends, and asks about each token once", async () => {
  await ends.look();
  await ends.look();
  expect(asked).toEqual(["/user first"]);
  const name = "REGISTRY_PASSWORD_GHCR_IO";
  expect(ends.state()).toEqual([{ name, endsAt: at(10).toISOString() }]);
  expect(changes).toBe(1);

  known.set("second", at(365));
  files.secrets[name] = "second";
  await ends.look();
  expect(ends.state()).toEqual([{ name, endsAt: at(365).toISOString() }]);
  known.set("third", "no end");
  files.secrets[name] = "third";
  await ends.look();
  expect(ends.state()).toEqual([]);
});

test("nobody else gets a token, and after its end or without GitHub the date from before counts", async () => {
  ends = make({ everyMs: 0 });
  files.toml = toml("registry.example.com");
  await ends.look();
  expect(asked).toEqual([]);
  files.toml = toml("ghcr.io");
  await ends.look();
  const before = ends.state();
  expect(before).toHaveLength(1);
  known.set("first", "ended");
  await ends.look();
  expect(asked).toHaveLength(2);
  expect(ends.state()).toEqual(before);
  await server.stop(true);
  await expect(ends.look()).rejects.toThrow();
  expect(ends.state()).toEqual(before);
});
