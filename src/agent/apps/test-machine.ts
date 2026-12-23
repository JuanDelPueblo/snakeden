import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FakeDocker } from "../docker/fake-docker.ts";
import { run, type Run } from "../run.ts";
import { createAppEngine, type EngineOptions } from "./engine.ts";
import { layoutOf } from "./layout.ts";
import { readPlainly } from "./plain-reader.ts";
import type { AppEngine } from "./types.ts";

export const machine = "home";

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

/** Secrets that aren't, because SOPS isn't on every computer that runs the tests. */
export const fakeSecret = (content: unknown) =>
  `not really encrypted ${JSON.stringify(content)}`;

const withFakeSops =
  (run: Run): Run =>
  async (command, options) => {
    if (command[0] !== "sops") return await run(command, options);
    const text = readFileSync(command.at(-1)!, "utf8");
    const [, content] = /^not really encrypted (.*)$/s.exec(text) ?? [];
    if (!content) return { code: 1, out: "", error: "sops metadata not found" };
    const target = command[command.indexOf("--output") + 1];
    if (!command.includes("--output"))
      return { code: 0, out: content, error: "" };
    writeFileSync(target!, JSON.parse(content));
    return { code: 0, out: "", error: "" };
  };

/** A machine with a Docker that only exists in memory. */
export class TestMachine {
  readonly folder = mkdtempSync(join(tmpdir(), "apps-"));
  readonly repo = new TestRepo(join(this.folder, "config"));
  readonly root = join(this.folder, "snakeden");
  readonly layout = layoutOf(this.root);
  readonly docker = new FakeDocker();
  /** The mount points that are there. */
  readonly mounts = new Set<string>();
  readonly openPorts = new Map<string, string>();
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
      readApp: readPlainly,
      root: this.root,
      docker: this.docker,
      firewall: {
        open: async (app, ports) => {
          const text = ports.map(({ from, protocol }) => `${from}/${protocol}`);
          if (text.length > 0) this.openPorts.set(app, text.join());
          else this.openPorts.delete(app);
        },
      },
      isMounted: (path) => this.mounts.has(path),
      // Nothing listens there.
      traefik: { host: "127.0.0.1", port: 9 },
      timing: { limitMs: 30, crashingMs: -1, everyMs: 5 },
      leastFreeBytes: 0,
      ...options,
      run: withFakeSops(options.run ?? run),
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

/** An app with a database, a config file, a secret, an address and a port. */
export const wiki = (tag: string, more: AppFiles = {}): AppFiles => ({
  "compose.yaml": `services:
  web:
    image: wiki:${tag}
    restart: unless-stopped
    volumes: ["\${APP_DATA}/db:/data", "./wiki.conf:/wiki.conf:ro", "\${APP_SECRETS}/key.pem:/key.pem:ro"]
  clean:
    image: cleaner:1
    profiles: [job]
`,
  "wiki.conf": `version = ${tag}\n`,
  "traefik.yaml": `http:
  routers:
    wiki: { rule: "Host(\`wiki.example.com\`)", service: wiki }
  services:
    wiki: { loadBalancer: { servers: [{ url: "http://wiki:80" }] } }
# ${tag}
`,
  "secrets.env": fakeSecret({ PASSWORD: `password of ${tag}` }),
  "secrets/key.pem": fakeSecret(`key of ${tag}`),
  "app.toml": 'name = "Wiki"\nports = ["53/udp"]\n',
  ...more,
});
