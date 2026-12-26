import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import type { RequestListener } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FakeDocker } from "../docker/fake-docker.ts";
import { run, type Run } from "../run.ts";
import { createAppEngine, type EngineOptions } from "./engine.ts";
import { layoutOf } from "./layout.ts";
import type { AppEngine } from "./types.ts";

export const machine = "home";

/** Serve the response the agent would receive through the reverse proxy. */
export async function testTraefik(handler: RequestListener) {
  const certificate = Bun.spawnSync([
    ...["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes"],
    ...["-keyout", "-", "-out", "-", "-subj", "/CN=x"],
  ]);
  if (certificate.exitCode !== 0) {
    throw new Error("Couldn't create a temporary HTTPS certificate.");
  }
  const made = certificate.stdout.toString();
  const server = createServer({ key: made, cert: made }, handler);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as { port: number };
  return {
    host: "127.0.0.1",
    port,
    [Symbol.dispose]() {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** The files of an app, by their path in its folder. Undefined takes one away. */
export type AppFiles = Record<string, string | undefined>;

/** A config repo in a folder, instead of on GitHub. */
export class TestRepo {
  readonly folder: string;

  constructor(folder: string) {
    this.folder = folder;
    mkdirSync(folder, { recursive: true });
    this.git("init", "--quiet", "--initial-branch=main");
    this.write("README.md", "Everything here is only for tests.\n");
    this.write(`${machine}/machine.toml`, "");
    this.commit();
  }

  /** Writes files of an app, and answers with the new commit. */
  save(app: string, files: AppFiles): string {
    for (const [path, text] of Object.entries(files)) {
      this.write(`${machine}/${app}/${path}`, text);
    }
    return this.commit();
  }

  write(path: string, text: string | undefined): void {
    const file = join(this.folder, path);
    mkdirSync(dirname(file), { recursive: true });
    if (text === undefined) rmSync(file, { recursive: true });
    else writeFileSync(file, text);
  }

  commit(): string {
    this.git("add", "--all");
    this.git("commit", "--quiet", "--allow-empty", "--message", "Change");
    return this.git("rev-parse", "HEAD");
  }

  git(...command: string[]): string {
    const who = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
    const { exitCode, stdout, stderr } = Bun.spawnSync(
      ["git", "-C", this.folder, ...who, ...command],
      {
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      },
    );
    if (exitCode !== 0) throw new Error(stderr.toString());
    return stdout.toString().trim();
  }
}

const hide = (text: string) =>
  `ENC[${Buffer.from(text).toString("base64url")}]`;
const show = (text: string) => Buffer.from(text, "base64url").toString();

/** Values that only look encrypted, because SOPS isn't on every computer that runs the tests. */
export const fakeValues = (values: Record<string, string>) =>
  [
    ...Object.entries(values).map(([name, value]) => `${name}=${hide(value)}`),
    "sops_mac=ENC[]",
    "",
  ].join("\n");
export const fakeFile = (text: string) =>
  JSON.stringify({ data: hide(text), sops: {} });

export const withFakeSops =
  (run: Run): Run =>
  async (command, options) => {
    if (command[0] !== "sops") return await run(command, options);
    const text = readFileSync(command.at(-1)!, "utf8");
    if (!text.includes("sops")) {
      return { code: 1, out: "", error: "sops metadata not found" };
    }
    const hidden = [...text.matchAll(/(?:^(\w+)=|:")ENC\[([^\]]+)\]/gm)];
    if (command.includes("--output")) {
      const target = command[command.indexOf("--output") + 1]!;
      writeFileSync(target, show(hidden[0]![2]!));
      return { code: 0, out: "", error: "" };
    }
    const values = hidden.map(([, name, value]) => [name, show(value!)]);
    const out = JSON.stringify(Object.fromEntries(values));
    return { code: 0, out, error: "" };
  };

/** A machine with a Docker that only exists in memory. */
export class TestMachine {
  readonly folder = mkdtempSync(join(tmpdir(), "apps-"));
  readonly repo = new TestRepo(join(this.folder, "config"));
  readonly root = join(this.folder, "snakeden");
  /** The home folder of root on it. */
  readonly home = join(this.folder, "root");
  readonly layout = layoutOf(this.root);
  readonly docker = new FakeDocker();
  /** The mount points that are there. */
  readonly mounts = new Set<string>();
  readonly openPorts = new Map<string, string>();
  /** Then nothing can be decrypted anymore. */
  isKeyGone = false;
  engine: AppEngine;

  constructor() {
    this.engine = this.start();
  }

  /** Starts the agent anew. The one before is gone, whatever it was doing. */
  start(options: Partial<EngineOptions> = {}): AppEngine {
    this.engine = createAppEngine({
      machine,
      repo: { url: this.repo.folder },
      keyFile: join(this.folder, "key"),
      ...{ root: this.root, home: this.home },
      docker: this.docker,
      firewall: {
        allow: async (app, { openings, waysOut }) => {
          const ports = openings.map(
            ({ from, protocol }) => `${from}/${protocol}`,
          );
          const text = [...ports, ...waysOut].join();
          if (text) this.openPorts.set(app, text);
          else this.openPorts.delete(app);
        },
      },
      isMounted: (path) => this.mounts.has(path),
      // Nothing listens there.
      traefik: { host: "127.0.0.1", port: 9 },
      timing: { limitMs: 30, crashingMs: -1, everyMs: 5 },
      leastFreeBytes: 0,
      ...options,
      run: async (command, more) =>
        command[0] === "sops" && this.isKeyGone
          ? { code: 1, out: "", error: "failed to get the data key" }
          : await withFakeSops(options.run ?? run)(command, more),
    });
    return this.engine;
  }

  data(app: string): string | undefined {
    return read(join(this.layout.app(app).data, "db", "written-by"));
  }

  state(app: string) {
    return JSON.parse(read(this.layout.app(app).state) ?? "{}");
  }

  remove(): void {
    rmSync(this.folder, { recursive: true, force: true });
  }
}

export const read = (path: string) =>
  existsSync(path) ? readFileSync(path, "utf8") : undefined;

/** Everything in a folder, without the content. */
export const allIn = (folder: string): string[] =>
  existsSync(folder)
    ? readdirSync(folder, { recursive: true }).map(String).sort()
    : [];

export const copyAll = (from: string, to: string) =>
  cpSync(from, to, { recursive: true, verbatimSymlinks: true });

/** "wiki:2.0-crashes" for "2-crashes". See `FakeDocker` for what it means. */
export const imageOf = (tag: string) => `wiki:${tag.replace(/^\d+/, "$&.0")}`;

export const settings = (more = "") => `name = "Wiki"
ports = ["53/udp"]
${more}
[[job]]
name = "Clean up"
service = "clean"
`;

/** An app with a database, a config file, a secret, an address and a port. */
export const wiki = (tag: string, more: AppFiles = {}): AppFiles => ({
  "compose.yaml": `services:
  web:
    image: ${imageOf(tag)}
    restart: unless-stopped
    environment: ["PASSWORD=\${PASSWORD}"]
    volumes: ["\${APP_DATA}/db:/data", "./wiki.conf:/wiki.conf:ro", "\${APP_SECRETS}/key.pem:/key.pem:ro"]
    ports: ["5353:53/udp"]
    networks: { proxy: { aliases: [wiki] } }
  clean:
    image: cleaner:1.0
    profiles: [job]
networks: { proxy: { external: true } }
`,
  "wiki.conf": `version = ${tag}\n`,
  "traefik.yaml": `http:
  routers:
    wiki: { rule: "Host(\`wiki.example.com\`)", service: wiki }
  services:
    wiki: { loadBalancer: { servers: [{ url: "http://wiki:80" }] } }
# ${tag}
`,
  "secrets.env": fakeValues({ PASSWORD: `password of ${tag}` }),
  "secrets/key.pem": fakeFile(`key of ${tag}`),
  "app.toml": settings(),
  ...more,
});
