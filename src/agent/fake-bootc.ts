// A machine whose system is an image, and the registry that its versions come from, for tests. It answers
// the commands of bootc 1.17 and skopeo that the agent uses, in the words that were recorded from them.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Run } from "./run.ts";

const recorded = (name: string) =>
  readFileSync(join(import.meta.dir, "fixtures/bootc", name), "utf8");
const answers = {
  status: JSON.parse(recorded("booted.json")),
  available: recorded("check-available.txt"),
  nothing: recorded("check-nothing.txt"),
  inspect: JSON.parse(recorded("skopeo-inspect.json")),
};

export type FakeVersion = {
  /** For example "20261222". */
  version: string;
  securityAt?: string;
  zfs?: string;
  isUnsigned?: boolean;
};
type Entry = { version: string; image: string; downloadOnly?: boolean };
type State = {
  /** Oldest first. The last one is "stable". */
  versions: FakeVersion[];
  booted: Entry;
  staged?: Entry;
  rollback?: Entry;
  isBackQueued?: boolean;
  isOffline?: boolean;
  /** The version that was pulled last under each name. It stays, whatever runs. */
  pulled: Record<string, string>;
  starts: number;
};

export const repository = "registry.example.com/snakeden-os";
export const digestOf = (version: string) =>
  `sha256:${createHash("sha256").update(version).digest("hex")}`;
export const builtAt = (version: string) =>
  `${version.slice(0, 4)}-${version.slice(4, 6)}-${version.slice(6, 8)}T04:00:00Z`;

export class FakeBootc {
  state: State;
  /** What was asked for, without the questions. */
  readonly commands: string[] = [];
  /** Another process sees the same machine. */
  private readonly path: string | undefined;

  constructor(versions: FakeVersion[] | string) {
    this.path = typeof versions === "string" ? versions : undefined;
    const first = Array.isArray(versions) ? versions : [];
    this.state = {
      ...{ versions: first, starts: 1 },
      pulled: { [`${repository}:stable`]: first[0]?.version ?? "" },
      booted: {
        version: first[0]?.version ?? "",
        image: `${repository}:stable`,
      },
    };
    this.read();
  }

  static write(path: string, versions: FakeVersion[]): void {
    writeFileSync(path, JSON.stringify(new FakeBootc(versions).state));
  }

  private read() {
    if (this.path && existsSync(this.path)) {
      this.state = JSON.parse(readFileSync(this.path, "utf8"));
    }
  }

  private save() {
    if (this.path) writeFileSync(this.path, JSON.stringify(this.state));
  }

  /** What a restart of the machine does. */
  restart(): void {
    this.read();
    const { booted, staged, rollback, isBackQueued } = this.state;
    if (staged && !staged.downloadOnly) {
      Object.assign(this.state, { booted: staged, rollback: booted });
    } else if (isBackQueued && rollback) {
      Object.assign(this.state, { booted: rollback, rollback: booted });
    }
    delete this.state.staged;
    delete this.state.isBackQueued;
    this.state.starts++;
    this.save();
  }

  run: Run = async (command) => {
    this.read();
    const words = command.slice(
      command.findIndex((one) => !/^(nice|ionice|-.*|\d+)$/.test(one)),
    );
    const line = words.join(" ");
    const ok = (out = "") => ({ code: 0, out, error: "" });
    const fail = (error: string) => ({ code: 1, out: "", error });
    const { state } = this;
    const stable = state.versions.at(-1)!;
    if (line === "bootc status --json --format-version=1") {
      return ok(JSON.stringify(this.status()));
    }
    const isNetless = /^bootc (rollback|upgrade --from-downloaded)$/;
    if (state.isOffline && !isNetless.test(line)) {
      return fail("dial tcp: lookup registry.example.com: no such host");
    }
    if (words[0] === "skopeo") return this.ask(words.slice(1), ok, fail);
    if (words[0] !== "bootc") return fail(`${words[0]} isn't here.`);

    const spec = this.spec();
    if (line === "bootc upgrade --check") {
      if (stable.isUnsigned) return fail(unsigned("Upgrading"));
      // As the real one, this doesn't look at what runs.
      if (spec.includes("@") || stable.version === state.pulled[spec]) {
        return ok(answers.nothing);
      }
      return ok(
        answers.available
          .replace(/sha256:\w+/, digestOf(stable.version))
          .replace(/(Version: ).*/, `$1${stable.version}`),
      );
    }
    this.commands.push(line);
    if (line === "bootc rollback") {
      if (!state.rollback) return fail("error: No rollback available");
      state.isBackQueued = !state.isBackQueued;
      delete state.staged;
    } else if (line === "bootc upgrade --from-downloaded") {
      if (!state.staged) return fail("error: No staged deployment found");
      delete state.staged.downloadOnly;
    } else if (words[1] === "upgrade") {
      if (stable.isUnsigned) return fail(unsigned("Upgrading"));
      state.pulled[spec] = stable.version;
      if (stable.version === state.booted.version) {
        this.save();
        return ok("No update available.\n");
      }
      state.staged = {
        ...{ version: stable.version, image: spec },
        ...(words.includes("--download-only") && { downloadOnly: true }),
      };
    } else {
      const image = words.at(-1)!;
      const found = this.find(image);
      if (!found) return fail("error: Switching: manifest unknown");
      if (found.isUnsigned) return fail(unsigned("Switching"));
      state.pulled[image] = found.version;
      state.staged = { version: found.version, image };
    }
    this.save();
    return ok();
  };

  /** The image of what starts next names where updates come from. */
  private spec = () => (this.state.staged ?? this.state.booted).image;

  private find(image: string): FakeVersion | undefined {
    const { versions } = this.state;
    const [, digest] = image.split("@");
    const tag = image.slice(repository.length + 1);
    if (tag === "stable") return versions.at(-1);
    return versions.find(({ version }) =>
      digest ? digestOf(version) === digest : version === tag,
    );
  }

  private ask(
    [what, ...rest]: string[],
    ok: (out: string) => { code: number; out: string; error: string },
    fail: (error: string) => { code: number; out: string; error: string },
  ) {
    const image = rest.at(-1)!.replace("docker://", "");
    if (what === "list-tags") {
      const tags = this.state.versions.map(({ version }) => version);
      const Tags = [...tags, "stable", "sha256-0123.sig"];
      return ok(JSON.stringify({ Repository: repository, Tags }));
    }
    const found = this.find(image);
    if (!found) return fail(`reading manifest: manifest unknown`);
    const { version, securityAt, zfs } = found;
    return ok(
      JSON.stringify({
        ...answers.inspect,
        ...{ Digest: digestOf(version), Created: builtAt(version) },
        Labels: {
          ...answers.inspect.Labels,
          "org.opencontainers.image.version": version,
          "org.opencontainers.image.created": builtAt(version),
          ...(securityAt && { "org.snakeden.security": securityAt }),
          ...(zfs && { "org.snakeden.zfs": zfs }),
        },
      }),
    );
  }

  private status() {
    const { booted, staged, rollback, isBackQueued } = this.state;
    const like = answers.status.status.booted;
    const entry = (one: Entry | undefined) =>
      one
        ? {
            ...like,
            cachedUpdate: null,
            downloadOnly: one.downloadOnly ?? false,
            image: {
              ...like.image,
              image: { ...like.image.image, image: one.image },
              imageDigest: digestOf(one.version),
              timestamp: builtAt(one.version),
              version: one.version,
            },
          }
        : null;
    return {
      ...answers.status,
      spec: { image: { image: this.spec(), transport: "registry" } },
      status: {
        ...answers.status.status,
        ...{ booted: entry(booted), staged: entry(staged) },
        ...{ rollback: entry(rollback), rollbackQueued: isBackQueued ?? false },
      },
    };
  }
}

const unsigned = (what: string) =>
  `error: ${what}: Preparing import: Fetching manifest: failed to invoke method OpenImage: A signature was required, but no signature exists`;
