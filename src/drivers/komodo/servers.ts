import type { Types } from "komodo_client";
import type { AppsAccess, AppsHost } from "../../core/apps-host.ts";
import { Problem } from "../../core/drivers.ts";
import {
  checkVersion,
  connect,
  connectionProblem,
  requestProblem,
} from "./api.ts";

/** Tells the servers that the den made from those that someone else made. */
const madeHere = "Added by SnakeDen";
/** Komodo's own config files start with these. */
const examples = ["komodo.example.com", "example.komodo.com"];

/** Makes a server in Komodo for each machine that joins. */
export function komodoServers(options: {
  url: string;
  key: string;
  secret: string;
}): AppsHost {
  const client = connect(options.url, options.key, options.secret);

  /** Throws a `Problem` when a new machine couldn't use this Komodo. */
  async function check(): Promise<Omit<AppsAccess, "server">> {
    const [{ version }, info, user] = await Promise.all([
      client.read("GetVersion", {}),
      client.read("GetCoreInfo", {}),
      client.getUser(),
    ]).catch((error: unknown) => {
      throw new Problem(connectionProblem(error), 502, { cause: error });
    });
    checkVersion(version);
    if (!user.admin && info.disable_non_admin_create) {
      throw new Problem(
        "Komodo lets only administrators add servers. Remove KOMODO_DISABLE_NON_ADMIN_CREATE from its settings.",
      );
    }
    if (!user.admin && !user.create_server_permissions) {
      throw new Problem(
        `SnakeDen isn't allowed to add servers in Komodo. Open Settings, Users and ${user.username} there, and turn on "Create Server Permission".`,
      );
    }
    // Komodo gives its KOMODO_HOST here, unless webhooks have an address of their own.
    const coreUrl =
      publicAddress(info.webhook_base_url) ??
      (options.url.startsWith("https:")
        ? publicAddress(options.url)
        : undefined);
    if (!coreUrl) {
      throw new Problem(
        "Other machines can't reach Komodo at the address in its settings. Set KOMODO_HOST in Komodo to one that works on every machine.",
      );
    }
    // Since 2.4, the fingerprint of a second key follows, which Periphery 2.3 can't read.
    const corePublicKey = info.public_key.split(".")[0]!;
    return { coreUrl, version, corePublicKey };
  }

  /** Asks for all, because Komodo 2.3 has no clear answer about one that doesn't exist. */
  async function find(name: string): Promise<Types.Server | undefined> {
    const servers = await client.read("ListFullServers", { limit: 0 });
    return servers.find((server) => server.name === name);
  }

  const mark = (id: string) =>
    client.write("UpdateResourceMeta", {
      target: { type: "Server", id },
      description: madeHere,
    });

  async function register(name: string, publicKey: string): Promise<void> {
    const server = await find(name);
    if (!server) {
      const { _id } = await client.write("CreateServer", {
        name,
        // The program on the machine warns about its disks itself.
        config: { enabled: true, send_disk_alerts: false },
        public_key: publicKey,
      });
      await mark(_id!.$oid);
      return;
    }
    const id = server._id!.$oid;
    const { public_key, pending_public_key } = server.info ?? {};
    if (publicKey === public_key || publicKey === pending_public_key) {
      // Only this machine has the other half. The answer to an earlier try may have got lost.
      if (server.description === "") await mark(id);
      return;
    }
    if (server.description !== madeHere) {
      throw new Problem(
        `Komodo has another server called ${name}. Rename it there, or add this machine with another name.`,
        409,
      );
    }
    const { status } = await client.read("GetServerState", { server: id });
    if (status === "Ok") {
      throw new Problem(
        `Another machine is connected to Komodo as ${name}. Add this one with another name.`,
        409,
      );
    }
    await client.write("UpdateServerPublicKey", {
      server: id,
      public_key: publicKey,
    });
  }

  return {
    async problem() {
      try {
        await check();
        return undefined;
      } catch (error) {
        if (error instanceof Problem) return error.message;
        throw error;
      }
    },

    async version() {
      try {
        return (await client.read("GetVersion", {})).version;
      } catch (error) {
        throw new Problem(connectionProblem(error), 502, { cause: error });
      }
    },

    async prepare(server, publicKey) {
      const access = await check();
      try {
        await register(server, publicKey);
      } catch (error) {
        throw requestProblem(error, `Couldn't add ${server} to Komodo.`);
      }
      return { ...access, server };
    },

    async remove(name) {
      try {
        const server = await find(name);
        if (!server) return "gone";
        // Someone else made it, or changed its description since.
        if (server.description !== madeHere) return "stays";
        // Komodo keeps the apps that were set up there, without a server, so that nobody loses their config.
        await client.write("DeleteServer", { id: server._id!.$oid });
        return "gone";
      } catch (error) {
        throw requestProblem(error, `Couldn't take ${name} out of Komodo.`);
      }
    },
  };
}

/** The address without a slash at its end. Undefined when only the same machine or network can know it. */
function publicAddress(address: string): string | undefined {
  const url = URL.parse(address);
  if (!url || !["http:", "https:"].includes(url.protocol)) return undefined;
  const { protocol, host, hostname, pathname } = url;
  const isIPv6 = hostname.startsWith("[");
  const isLocal =
    /^(127\.|0\.0\.0\.0$)|(^|\.)localhost$|(^|\.)docker\.internal$|^\[::1?\]$/.test(
      hostname,
    );
  // A name without a dot is one of Docker's.
  if (isLocal || !(isIPv6 || hostname.includes("."))) return undefined;
  if (examples.includes(hostname)) return undefined;
  return `${protocol}//${host}${pathname.replace(/\/+$/, "")}`;
}
