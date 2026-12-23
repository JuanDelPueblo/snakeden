import { afterEach, expect, test } from "bun:test";
import { Problem } from "../../core/drivers.ts";
import { ntfyDetails } from "./connection.ts";

const token = "tk_the_one_of_the_settings";
let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => server?.stop(true));

/** An ntfy in which each token reads some topics. */
function ntfy(tokens: Record<string, string[]>, expires = 0) {
  const asked: string[] = [];
  server = Bun.serve({
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      asked.push(pathname);
      const given = request.headers.get("authorization")!.split(" ")[1]!;
      const topics = tokens[given];
      if (!topics) return Response.json({ code: 40101 }, { status: 401 });
      if (pathname === "/v1/account") {
        const all = [
          { token: "tk_another", expires: 1 },
          { token, expires },
        ];
        return Response.json({ username: "den", tokens: all });
      }
      const [, topic = ""] = /^\/(.+)\/auth$/.exec(pathname) ?? [];
      return topic.split(",").every((one) => topics.includes(one))
        ? Response.json({ success: true })
        : Response.json({ code: 40301 }, { status: 403 });
    },
  });
  return { asked, url: server.url.origin };
}

const detailsFor = (url: string, more = {}) =>
  ntfyDetails({
    ...{ url, token, topics: () => ["alerts", "backups"] },
    words: {
      silent: "ntfy doesn't answer.",
      refusal: (status) => new Problem(`Error ${status}`),
    },
    ...more,
  });
const problemOf = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => (error as Error).message,
  );

test("the account says who it is and when its token ends, and nothing about other tokens", async () => {
  const end = Date.parse("2027-01-01T00:00:00Z") / 1000;
  const { url } = ntfy({ [token]: [] }, end);
  const ends: unknown[] = [];
  const page = await detailsFor(url, {
    onTokenEnd: (at: string) => ends.push(at),
  }).read();
  expect(page.facts).toContainEqual({ name: "User", value: "den" });
  expect(page.tokens).toMatchObject([
    { name: "NTFY_TOKEN", endsAt: "2027-01-01T00:00:00.000Z" },
  ]);
  expect(ends).toEqual(["2027-01-01T00:00:00.000Z"]);
  expect(JSON.stringify(page)).not.toContain("tk_");
});

test("a new token has to read every topic", async () => {
  const { url, asked } = ntfy({
    [token]: ["alerts", "backups"],
    tk_that_reads_only_one: ["alerts"],
    tk_that_reads_everything: ["alerts", "backups"],
  });
  const { test, tryTokens } = detailsFor(url);
  await test!();
  const attempt = (value: string, name = "NTFY_TOKEN") =>
    problemOf(tryTokens!([{ name, value }]));
  expect(await attempt("tk_that_nobody_knows")).toContain("doesn't accept");
  expect(await attempt("tk_that_reads_only_one")).toContain(
    "can't read backups",
  );
  expect(await attempt(token)).toContain("already");
  expect(await attempt("tk_that_reads_everything")).toBeUndefined();
  expect(await attempt("tk_that_reads_everything", "OTHER")).toContain(
    "doesn't use OTHER",
  );
  expect(new Set(asked)).toEqual(
    new Set(["/alerts,backups/auth", "/alerts/auth", "/backups/auth"]),
  );
});

test("a token never follows ntfy to another address", async () => {
  const elsewhere: (string | null)[] = [];
  using other = Bun.serve({
    port: 0,
    fetch(request) {
      elsewhere.push(request.headers.get("authorization"));
      return Response.json({ success: true });
    },
  });
  const target = other.url.href;
  server = Bun.serve({ port: 0, fetch: () => Response.redirect(target) });
  const { test, tryTokens } = detailsFor(server.url.origin);
  expect(await problemOf(test!())).toBe("Error 302");
  const tokens = [{ name: "NTFY_TOKEN", value: "tk_a_new_one_here" }];
  expect(await problemOf(tryTokens!(tokens))).toBe("Error 302");
  expect(elsewhere).toEqual([]);
});

test("without an answer, the page still has what the settings say", async () => {
  const { facts, tokens } = await detailsFor("http://127.0.0.1:1").read();
  expect(facts.map(({ name }) => name)).toEqual(["Address", "Topics"]);
  expect(tokens).toHaveLength(1);
});

test("a page doesn't wait for a silent ntfy, and has the account later", async () => {
  const wait = Promise.withResolvers<Response>();
  server = Bun.serve({ port: 0, fetch: () => wait.promise });
  const { read } = detailsFor(server.url.origin);
  const startedAt = performance.now();
  expect((await read()).tokens).toHaveLength(1);
  expect(performance.now() - startedAt).toBeLessThan(3000);
  wait.resolve(Response.json({ username: "den", tokens: [] }));
  await Bun.sleep(20);
  expect((await read()).facts).toContainEqual({ name: "User", value: "den" });
});

test("a login in the address doesn't reach the browser", async () => {
  const page = await detailsFor("http://sam:hidden@127.0.0.1:1").read();
  expect(JSON.stringify(page)).not.toContain("hidden");
  expect(page.facts[0]).toEqual({ name: "Address", value: "127.0.0.1:1" });
});
