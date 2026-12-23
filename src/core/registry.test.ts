import { expect, test } from "bun:test";
import { FakeRegistry } from "./fake-registry.ts";
import { RegistryBusy, registryClient, registryOf } from "./registry.ts";

const app = "ghcr.io/team/app";
const auth = btoa("sam:secret");

test("all versions are read, however many parts the list has", async () => {
  const registry = new FakeRegistry();
  registry.pageSize = 3;
  const names = Array.from({ length: 10 }, (_, i) => `1.${i}`);
  for (const name of names) registry.publish(`${app}:${name}`);
  const client = registryClient(registry.options)(app);
  expect(await client.tags()).toEqual(names);
  // One login is enough for all of it.
  const logins = registry.requests.filter(({ what }) => /\/token/.test(what));
  expect(logins).toHaveLength(1);
});

test("a private image needs the sign-in of the machine", async () => {
  const registry = new FakeRegistry();
  registry.signIns.set("ghcr.io", "sam:secret");
  const digest = registry.publish(`${app}:1.0`);
  const client = registryClient(registry.options);
  await expect(client(app).tags()).rejects.toThrow("or it's private");
  expect(await client(app, { auth }).tags()).toEqual(["1.0"]);
  expect(await client(app, { auth }).digest("1.0")).toBe(digest);
});

test("a sign-in goes only to the site of its registry", async () => {
  const registry = new FakeRegistry();
  registry.publish("team/app:1.0");
  registry.publish("lscr.io/team/app:1.0");
  registry.publish("gitlab.example.com/team/app:1.0");
  registry.realms.set("registry-1.docker.io", "https://auth.docker.io/token");
  registry.realms.set("lscr.io", "https://ghcr.io/token");
  registry.realms.set("gitlab.example.com", "http://gitlab.example.com/token");
  const tokenOf = async (image: string) => {
    registry.requests.length = 0;
    const client = registryClient(registry.options)(image, { auth });
    await client.tags().catch(() => {});
    return registry.requests.find(({ what }) => what.includes("/token"));
  };
  expect((await tokenOf("team/app"))?.authorization).toBe(`Basic ${auth}`);
  // Another owner gets the question without the password.
  const other = await tokenOf("lscr.io/team/app");
  expect(other?.what).toStartWith("GET ghcr.io /token");
  expect(other?.authorization).toBeUndefined();
  // Nothing goes out without encryption.
  expect(await tokenOf("gitlab.example.com/team/app")).toBeUndefined();
});

test("a redirect to another host doesn't take the token along", async () => {
  const seen: [string, string | null][] = [];
  const client = registryClient({
    lookup: async () => ["203.0.114.7"],
    async fetch(url, { headers }) {
      const own = new Headers(headers).get("authorization");
      seen.push([new URL(url).host, own]);
      if (url.startsWith("https://files.")) return Response.json({ tags: [] });
      return own
        ? Response.redirect("https://files.example.org/list", 307)
        : new Response("", {
            status: 401,
            headers: { "www-authenticate": "Basic realm=x" },
          });
    },
  });
  await client("reg.example.com/app", { auth }).tags();
  expect(seen).toEqual([
    ["reg.example.com", null],
    ["reg.example.com", `Basic ${auth}`],
    ["files.example.org", null],
  ]);
});

test("a registry at home counts when a file of the owner names it, and its answers lead nowhere else inside", async () => {
  const options = {
    lookup: async () => ["192.168.1.5"],
    fetch: async (url: string) =>
      url.includes("tags")
        ? Response.json({ tags: ["1.0"] })
        : Response.redirect("https://router.example.net/", 302),
  };
  const client = registryClient(options);
  const image = "registry.example.com/app";
  await expect(client(image).tags()).rejects.toThrow("only registries on the");
  const own = client(image, { mayBeInside: true });
  expect(await own.tags()).toEqual(["1.0"]);
  await expect(own.manifest("1.0")).rejects.toThrow("only registries on the");
});

test("a list without an end is given up, and it only goes on in the same list", async () => {
  const answering = (headers: (url: URL) => string, body = '{"tags":["1"]}') =>
    registryClient({
      lookup: async () => ["203.0.114.7"],
      fetch: async (url) => {
        expect(new URL(url).pathname).toBe("/v2/team/app/tags/list");
        return new Response(body, {
          headers: { link: headers(new URL(url)) },
        });
      },
    })(app);
  let count = 0;
  const endless = answering(
    () => `</v2/team/app/tags/list?n=${++count}>; rel="next"`,
  );
  await expect(endless.tags()).rejects.toThrow("too many versions");
  expect(count).toBeLessThan(300);
  const other = answering(() => `<https://evil.example.org/x>; rel="next"`);
  expect(await other.tags()).toEqual(["1"]);
  const long = answering(() => "", `{"tags":["${"1".repeat(5_000_000)}"]}`);
  await expect(long.tags()).rejects.toThrow("can't be read");
});

test("only what can be a tag is taken from a list", async () => {
  const client = registryClient({
    lookup: async () => ["203.0.114.7"],
    fetch: async () =>
      Response.json({ tags: ["1.0", "1.1\nx: y", 5, null, "a b", "../2"] }),
  })(app);
  expect(await client.tags()).toEqual(["1.0"]);
});

test("a registry that wants fewer requests says for how long", async () => {
  const registry = new FakeRegistry();
  registry.publish(`${app}:1.0`);
  registry.busy.set("ghcr.io", "120");
  const client = registryClient(registry.options)(app);
  const error = await client.tags().catch((error: unknown) => error);
  expect(error).toBeInstanceOf(RegistryBusy);
  expect((error as RegistryBusy).againMs).toBe(120_000);
  registry.busy.set("ghcr.io", "soon");
  await expect(client.tags()).rejects.toMatchObject({ againMs: undefined });
});

test("the registry of an image is known by its name", () => {
  expect(registryOf("nginx:1.0")).toBe("docker.io");
  expect(registryOf("team/app")).toBe("docker.io");
  expect(registryOf("ghcr.io/team/app:1")).toBe("ghcr.io");
  expect(registryOf("localhost:5000/app")).toBe("localhost:5000");
});
