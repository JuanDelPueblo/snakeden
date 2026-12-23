import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { constants, type FileHandle, open } from "node:fs/promises";
import { Resolver } from "node:dns/promises";
import { join } from "node:path";
import { readApp, settingsFile } from "../config/app.ts";
import { readAppSettings } from "../config/app-settings.ts";
import type { App } from "../config/app.ts";
import type { Files } from "../config/files.ts";
import { identify } from "../config/identity.ts";
import { readMachine } from "../config/machine.ts";
import { layoutOf } from "./apps/layout.ts";
import { AppStates } from "./apps/state.ts";
import { openInside } from "./backups/safe-place.ts";
import type { Docker } from "./docker/types.ts";
import { homeNames, readConfigFiles } from "./home-names.ts";
import type { OwnState } from "./protocol.ts";
import type { Run } from "./run.ts";
import { AgentProblem } from "./system.ts";

export type DnsState = NonNullable<OwnState["dns"]>;

/** Where Pi-hole keeps its settings, and where it looks for more of them, in its container. */
const ownFolder = "/etc/pihole";
const moreFolder = "/etc/dnsmasq.d";
const header = "# Written by SnakeDen. Whatever you change here gets lost.\n";
const pauseSeconds = 5 * 60;

/**
 * Looks after Pi-hole on this machine: gives it the names of the apps at home, and sees whether it
 * answers. The names go into a file of their own, which Pi-hole reads by itself as soon as it changes.
 * So they are also there after a restart, need no password, and never mix with the entries of a person.
 */
export class HomeDns {
  private readonly options: HomeDnsOptions;
  private known: { commit: string; files: Files } | undefined;
  private current: DnsState | undefined;
  /** Since when it doesn't answer. */
  private silentSince: number | undefined;
  private looking: Promise<void> | undefined;
  /** It has new settings that it only reads when it starts. */
  private isRestartDue = false;

  constructor(options: HomeDnsOptions) {
    this.options = options;
  }

  /** Undefined when no app of this machine is a DNS server. */
  state(): DnsState | undefined {
    return this.current;
  }

  async watch(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await this.look().catch((error) =>
        console.error("Couldn't look after the names at home:", error),
      );
      const { promise, resolve } = Promise.withResolvers<void>();
      const timer = setTimeout(resolve, this.options.everyMs ?? 30_000);
      signal.addEventListener("abort", () => resolve(), { once: true });
      await promise;
      clearTimeout(timer);
    }
  }

  /** Brings the names up to date, and looks how it is. */
  look(): Promise<void> {
    this.looking ??= this.lookOnce().finally(() => {
      this.looking = undefined;
    });
    return this.looking;
  }

  /** Lets everything through for five minutes, or ends that. */
  async pause(isPaused: boolean): Promise<void> {
    const app = this.findApp();
    if (!app) throw new AgentProblem("This machine has no Pi-hole.");
    // New names can restart it, and that would end the pause.
    await this.look();
    const answer = await this.ask(app, "POST", "/api/dns/blocking", {
      blocking: !isPaused,
      timer: isPaused ? pauseSeconds : null,
    });
    if (!answer) {
      throw new AgentProblem(
        `${identify(app).name} doesn't answer. Check that it runs.`,
      );
    }
    await this.look();
  }

  private async lookOnce(): Promise<void> {
    const before = JSON.stringify(this.current);
    const app = this.findApp();
    this.current = app && (await this.stateOf(app));
    if (!app) this.silentSince = undefined;
    if (JSON.stringify(this.current) !== before) this.options.changed();
  }

  /** The app that this machine runs as its DNS server, as it is installed. */
  private findApp(): App | undefined {
    const layout = layoutOf(this.options.root);
    const states = new AppStates(layout);
    for (const id of states.names()) {
      const { folder } = layout.app(id);
      const file = join(folder, settingsFile);
      if (!existsSync(file)) continue;
      const settings = readAppSettings(readFileSync(file, "utf8"), () => {});
      if (settings.provides?.kind !== "dns") continue;
      const compose = join(folder, "compose.yaml");
      const files = new Map([
        ["app.toml", readFileSync(file, "utf8")],
        ["compose.yaml", readFileSync(compose, "utf8")],
      ]);
      return readApp(`${this.options.machine}/${id}`, files).app;
    }
    return undefined;
  }

  private async stateOf(app: App): Promise<DnsState> {
    const { run, root, machine } = this.options;
    this.known = await readConfigFiles(run, root, this.known);
    const files = this.known?.files ?? new Map<string, string>();
    const toml = files.get(`${machine}/machine.toml`) ?? "";
    const address =
      readMachine(toml, () => {}).network?.address ?? (await this.addressNow());
    const { names, closed } = address
      ? homeNames(files, { machine, address })
      : { names: new Map<string, string>(), closed: [] };
    // Without a copy of the config repo, nobody knows which names are gone.
    const problem = address
      ? this.known && (await this.write(app, names))
      : "Nobody knows the address of this machine at home. Write it into [network] in machine.toml.";
    const place = address?.split("/")[0] ?? "127.0.0.1";
    const { answers, missing } = await this.check(place, names);
    const now = performance.now();
    if (answers) this.silentSince = undefined;
    else this.silentSince ??= now;
    // An update or a restart takes a moment, and that's no reason to worry anybody.
    const patienceMs = this.options.patienceMs ?? 90_000;
    const isSilent =
      this.silentSince !== undefined && now - this.silentSince >= patienceMs;
    const blocking = answers ? await this.readBlocking(app) : undefined;
    return {
      ...{ app: app.id, name: identify(app).name },
      answers: !isSilent,
      ...{ names: names.size, missing: missing.slice(0, 50) },
      ...(closed.length > 0 && { closed: closed.slice(0, 50) }),
      ...(problem && { problem }),
      ...(this.asksItself(place) && { asksItself: true }),
      ...blocking,
    };
  }

  /**
   * Writes the names where Pi-hole reads them. Without the second file, it would ask others for the IPv6
   * address of a name, and a name that is also in the public DNS would lead out of the house.
   */
  private async write(
    app: App,
    names: Map<string, string>,
  ): Promise<string | undefined> {
    const { data } = layoutOf(this.options.root).app(app.id);
    const own = folderAt(app, ownFolder);
    if (own === undefined) {
      return `${app.id} has no folder in \${APP_DATA} for ${ownFolder}, so nothing can be written there.`;
    }
    const all = [...names];
    const more = folderAt(app, moreFolder);
    if (more !== undefined) {
      // "local" also counts for all names below. The second line leaves those to others, because
      // example.com can be an app here and www.example.com something else.
      const local = all
        .map(([name]) => `local=/${name}/\nserver=/*.${name}/#\n`)
        .join("");
      const hasChanged = await writeInside(
        ...([data, more, "snakeden.conf", header + local] as const),
      );
      this.isRestartDue ||= hasChanged;
    }
    const hosts = all.map(([name, address]) => `${address} ${name}\n`).join("");
    const isNew = await writeInside(
      ...([data, `${own}/hosts`, "snakeden.list", header + hosts] as const),
    );
    if (this.isRestartDue) {
      // It takes a second. Until its first start is over, it doesn't answer, and gets asked again.
      const answer = await this.ask(app, "POST", "/api/action/restartdns");
      this.isRestartDue = answer === undefined;
    }
    // Otherwise the look that follows would miss the names that Pi-hole is just reading.
    if (isNew) await Bun.sleep(this.options.settleMs ?? 3_000);
    return undefined;
  }

  /** Asks for every name in the way in which a phone at home would. */
  private async check(server: string, names: Map<string, string>) {
    const resolve = this.options.resolve ?? askServer;
    const answers = (await resolve(server, "pi.hole")) !== undefined;
    const missing: string[] = [];
    if (answers) {
      for (const [name, address] of names) {
        const found = await resolve(server, name);
        if (!found?.includes(address)) missing.push(name);
      }
    }
    return { answers, missing };
  }

  private async readBlocking(
    app: App,
  ): Promise<Pick<DnsState, "blocks" | "pausedUntil">> {
    const answer = await this.ask(app, "GET", "/api/dns/blocking");
    if (!answer) return {};
    const { blocking, timer } = answer as {
      blocking?: unknown;
      timer?: unknown;
    };
    if (blocking !== "enabled" && blocking !== "disabled") return {};
    const isPaused = blocking === "disabled" && typeof timer === "number";
    const until = Date.now() + Number(timer) * 1000;
    return {
      blocks: blocking === "enabled",
      // Rounded, or it would be another one at each look.
      ...(isPaused && {
        pausedUntil: new Date(Math.ceil(until / 10_000) * 10_000).toISOString(),
      }),
    };
  }

  /**
   * Speaks with the API of Pi-hole in its container. Pi-hole makes a password for its own commands at each
   * start, and leaves it in its folder. Undefined when it doesn't answer.
   */
  private async ask(
    app: App,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const { root, docker } = this.options;
    const containers = await docker.containers(app.id).catch(() => []);
    // Something else can run next to it, such as a DNS server that it asks.
    const main = app.compose?.services.find(({ mounts }) =>
      mounts.some((one) => isAt(one.target, ownFolder)),
    );
    const address = containers
      .filter(
        ({ state, service }) => state === "running" && service === main?.name,
      )
      .flatMap(({ networks }) => networks)[0]?.address;
    if (!address) return undefined;
    const send = async (
      method: string,
      path: string,
      body?: unknown,
      sid?: string,
    ) => {
      const reply = await fetch(`http://${address}${path}`, {
        ...{ method, signal: AbortSignal.timeout(5_000) },
        ...(sid && { headers: { sid } }),
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      if (!reply.ok) throw new Error(`${path} answered ${reply.status}.`);
      return reply.status === 204 ? {} : await reply.json();
    };
    try {
      const { data } = layoutOf(root).app(app.id);
      const password = await readInside(
        ...([data, folderAt(app, ownFolder) ?? "", "cli_pw"] as const),
      );
      const { session } = (await send("POST", "/api/auth", {
        password: password?.trim() ?? "",
      })) as { session?: { sid?: string | null } };
      // Without a password, anybody may ask, and there is no session.
      const sid = session?.sid ?? undefined;
      try {
        return await send(method, path, body, sid);
      } finally {
        // There are only a few places for sessions.
        if (sid)
          await send("DELETE", "/api/auth", undefined, sid).catch(() => {});
      }
    } catch (error) {
      console.error(`Couldn't ask ${app.id}: ${error}`);
      return undefined;
    }
  }

  /** The address of this machine in its network, when machine.toml has none. */
  private async addressNow(): Promise<string | undefined> {
    const { run } = this.options;
    const route = await run(
      // Nothing is sent. This only looks up the way that it would take.
      ["ip", "-json", "-4", "route", "get", "192.0.2.1"],
    ).catch(() => undefined);
    const all = await run(["ip", "-json", "-4", "address"]).catch(
      () => undefined,
    );
    if (route?.code !== 0 || all?.code !== 0) return undefined;
    const [{ prefsrc } = {}] = JSON.parse(route.out) as { prefsrc?: string }[];
    const links = JSON.parse(all.out) as {
      addr_info?: { local: string; prefixlen: number }[];
    }[];
    const own = links
      .flatMap(({ addr_info = [] }) => addr_info)
      .find(({ local }) => local === prefsrc);
    return own && `${own.local}/${own.prefixlen}`;
  }

  /** Then it couldn't download a new Pi-hole when the old one doesn't work. */
  private asksItself(own: string): boolean {
    const servers = (this.options.nameServers ?? readNameServers)();
    return servers.includes(own);
  }
}

const isAt = (target: string, place: string) =>
  target.replace(/\/$/, "") === place;

/** The part of the data of an app that is mounted at a place in its container. */
function folderAt({ compose }: App, place: string): string | undefined {
  const mounts = compose?.services.flatMap(({ mounts }) => mounts) ?? [];
  const source = mounts.find(
    ({ type, target }) => type === "bind" && isAt(target, place),
  )?.source;
  const [, path] = /^\$\{?APP_DATA\}?(?:\/(.*))?$/.exec(source ?? "") ?? [];
  return source?.includes("APP_DATA") ? (path ?? "") : undefined;
}

/**
 * Writes a file into a folder that belongs to an app. False when it's there with this text already, or
 * when the folder isn't there yet. The app can put a link anywhere, so nothing here follows one.
 */
async function writeInside(
  top: string,
  folder: string,
  name: string,
  text: string,
): Promise<boolean> {
  if (!existsSync(top)) return false;
  if ((await readInside(top, folder, name)) === text) return false;
  const place = openInside(top, folder);
  try {
    const wanted = folder.split("/").filter(Boolean).join("/");
    if (place.inside !== wanted) return false;
    // Pi-hole leaves out files whose name begins with a dot.
    const draft = join(place.path, `.snakeden-${randomUUID()}`);
    const { O_CREAT, O_EXCL, O_NOFOLLOW, O_WRONLY } = constants;
    const flags = O_CREAT | O_EXCL | O_NOFOLLOW | O_WRONLY;
    let file: FileHandle | undefined;
    try {
      file = await open(draft, flags, 0o644);
      await file.writeFile(text);
      await file.chmod(0o644);
      await file.sync();
      await file.close();
      renameSync(draft, join(place.path, name));
    } catch (error) {
      rmSync(draft, { force: true });
      throw error;
    }
    return true;
  } finally {
    place.close();
  }
}

async function readInside(
  top: string,
  folder: string,
  name: string,
): Promise<string | undefined> {
  if (!existsSync(top)) return undefined;
  const place = openInside(top, folder);
  try {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
    const file = await open(
      join(place.path, name),
      O_RDONLY | O_NOFOLLOW | O_NONBLOCK,
    ).catch(() => undefined);
    try {
      return await file?.readFile("utf8");
    } finally {
      await file?.close();
    }
  } finally {
    place.close();
  }
}

/** The addresses of a name. Empty when there are none, and undefined without an answer. */
async function askServer(
  server: string,
  name: string,
): Promise<string[] | undefined> {
  const resolver = new Resolver({ timeout: 2_000, tries: 2 });
  resolver.setServers([server]);
  try {
    return await resolver.resolve4(name);
  } catch (error) {
    const { code } = error as { code?: string };
    return code === "ENODATA" || code === "ENOTFOUND" ? [] : undefined;
  }
}

/** Whom this machine itself asks for names. */
function readNameServers(): string[] {
  // The first one is there when systemd stands in between, and then the other one names only that.
  for (const file of ["/run/systemd/resolve/resolv.conf", "/etc/resolv.conf"]) {
    if (!existsSync(file)) continue;
    return [
      ...readFileSync(file, "utf8").matchAll(/^nameserver\s+(\S+)/gm),
    ].map(([, server]) => server!);
  }
  return [];
}

export type HomeDnsOptions = {
  run: Run;
  /** The folder of the agent. */
  root: string;
  /** The name of the folder of this machine in the config repo. */
  machine: string;
  docker: Pick<Docker, "containers">;
  /** Called when `state` says something else. */
  changed(): void;
  // The rest is for tests.
  everyMs?: number;
  patienceMs?: number;
  settleMs?: number;
  resolve?: (server: string, name: string) => Promise<string[] | undefined>;
  nameServers?: () => string[];
};
