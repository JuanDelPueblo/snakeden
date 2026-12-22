import { expect, test } from "bun:test";
import { komodoServers } from "./servers.ts";

type FakeServer = {
  _id: { $oid: string };
  name: string;
  description: string;
  info: { public_key: string; pending_public_key?: string };
  config: Record<string, unknown>;
  state: "Ok" | "NotOk";
};

type Params = Record<
  "id" | "name" | "server" | "public_key" | "description",
  string
> & { config: FakeServer["config"]; target: { id: string } };

/** A Komodo that keeps servers. Tests change what it says about itself. */
function fakeKomodo() {
  const info = {
    webhook_base_url: "https://komodo.example.org/",
    disable_non_admin_create: false,
    public_key: "MCowBQYDK2VuAyEA+core=.fingerprint=",
  };
  const user = {
    username: "snakeden",
    admin: false,
    create_server_permissions: true,
  };
  const servers: FakeServer[] = [];
  const byId = (id: string) =>
    servers.find(({ _id, name }) => _id.$oid === id || name === id)!;
  const replies: Record<string, (params: Params) => unknown> = {
    "read/GetVersion": () => ({ version: "2.4.0" }),
    "read/GetCoreInfo": () => info,
    user: () => user,
    "read/ListFullServers": () => servers,
    "read/GetServerState": ({ server }) => ({ status: byId(server).state }),
    "write/CreateServer": ({ name, config, public_key }) => {
      const server: FakeServer = {
        _id: { $oid: String(servers.length) },
        name,
        description: "",
        info: { public_key },
        config,
        state: "NotOk",
      };
      servers.push(server);
      return server;
    },
    "write/UpdateResourceMeta": ({ target, description }) => {
      byId(target.id).description = description;
      return {};
    },
    "write/UpdateServerPublicKey": ({ server, public_key }) => {
      byId(server).info.public_key = public_key;
      return {};
    },
    "write/DeleteServer": ({ id }) =>
      servers.splice(servers.indexOf(byId(id)), 1)[0],
  };
  const web = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname.slice(1);
      const params =
        request.method === "POST" ? ((await request.json()) as Params) : null;
      const reply = replies[path]!(params!);
      return reply instanceof Response ? reply : Response.json(reply);
    },
  });
  return {
    info,
    user,
    servers,
    replies,
    host: komodoServers({ url: web.url.href, key: "K_1", secret: "S_1" }),
    [Symbol.dispose]: () => void web.stop(true),
  };
}

test("a machine gets a server of its own, and the same one again", async () => {
  using komodo = fakeKomodo();
  const { host, servers } = komodo;
  expect(await host.prepare("attic", "key-1")).toEqual({
    coreUrl: "https://komodo.example.org",
    version: "2.4.0",
    corePublicKey: "MCowBQYDK2VuAyEA+core=",
    server: "attic",
  });
  expect(servers).toMatchObject([
    { name: "attic", config: { enabled: true, send_disk_alerts: false } },
  ]);

  // The command runs again on the same machine, whose Periphery may be connected by now.
  servers[0]!.state = "Ok";
  await host.prepare("attic", "key-1");
  // Komodo changes keys by itself from time to time.
  servers[0]!.info.pending_public_key = "key-2";
  await host.prepare("attic", "key-2");
  expect(servers[0]!.info.public_key).toBe("key-1");
  await expect(host.prepare("attic", "key-3")).rejects.toThrow(
    "Another machine is connected to Komodo as attic.",
  );
  // Its disk was replaced.
  servers[0]!.state = "NotOk";
  await host.prepare("attic", "key-3");
  expect(servers).toMatchObject([{ info: { public_key: "key-3" } }]);

  await host.remove("attic");
  await host.remove("attic");
  expect(servers).toEqual([]);
});

test("a server that someone else made is never taken over or deleted", async () => {
  using komodo = fakeKomodo();
  const { host, servers } = komodo;
  const other: FakeServer = {
    _id: { $oid: "7" },
    name: "attic",
    description: "",
    info: { public_key: "" },
    config: {},
    state: "NotOk",
  };
  servers.push(other);
  await expect(host.prepare("attic", "key-1")).rejects.toThrow(
    "Komodo has another server called attic.",
  );
  await host.remove("attic");
  expect(servers).toEqual([other]);
});

test("a server that was made before the den lost the answer still belongs to the machine", async () => {
  using komodo = fakeKomodo();
  const { host, servers, replies } = komodo;
  const mark = replies["write/UpdateResourceMeta"]!;
  replies["write/UpdateResourceMeta"] = () => new Response("", { status: 502 });
  await expect(host.prepare("attic", "key-1")).rejects.toThrow(
    "Couldn't add attic to Komodo.",
  );
  replies["write/UpdateResourceMeta"] = mark;
  await host.prepare("attic", "key-1");
  expect(servers).toHaveLength(1);
  await host.remove("attic");
  expect(servers).toEqual([]);
});

test("what is missing in Komodo is named before a machine joins", async () => {
  using komodo = fakeKomodo();
  const { host, info, user } = komodo;
  expect(await host.problem()).toBeUndefined();

  user.create_server_permissions = false;
  expect(await host.problem()).toContain(
    'Open Settings, Users and snakeden there, and turn on "Create Server Permission".',
  );
  info.disable_non_admin_create = true;
  expect(await host.problem()).toContain("KOMODO_DISABLE_NON_ADMIN_CREATE");
  user.admin = true;
  expect(await host.problem()).toBeUndefined();

  for (const address of [
    "http://localhost:9120",
    "http://127.0.0.1:9120",
    "http://[::1]:9120",
    "http://komodo-core:9120",
    "http://host.docker.internal:9120",
    "https://komodo.example.com",
    "komodo",
    "",
  ]) {
    info.webhook_base_url = address;
    expect(await host.problem()).toContain("Set KOMODO_HOST");
    await expect(host.prepare("attic", "key-1")).rejects.toThrow("KOMODO_HOST");
  }
  for (const [address, coreUrl] of [
    ["http://192.0.2.7:9120", "http://192.0.2.7:9120"],
    ["http://[2001:db8::7]:9120", "http://[2001:db8::7]:9120"],
    ["https://home.example.org/komodo/", "https://home.example.org/komodo"],
  ] as const) {
    info.webhook_base_url = address;
    expect((await host.prepare("attic", "key-1")).coreUrl).toBe(coreUrl);
  }
});

test("a Komodo that doesn't answer is the problem", async () => {
  const host = komodoServers({
    url: "http://127.0.0.1:9",
    key: "K_1",
    secret: "S_1",
  });
  expect(await host.problem()).toStartWith("Komodo doesn't answer.");
});
