import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { mkdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Build } from "../../config/app-settings.ts";
import { localImagesIn, whyNotLocal } from "../../config/dockerfile.ts";
import { readImage } from "../../config/image.ts";
import {
  buildIdOf,
  commitIn,
  isHigherTag,
  isLocalImage,
  isRecipe,
  newestOf,
  newestTag,
  recipeFiles,
  type Source,
  tagOf,
  unbuiltTag,
} from "../../config/source.ts";
import { readEnv } from "../docker/env-file.ts";
import {
  type BuildOptions,
  type Docker,
  DockerError,
  OutOfMemory,
} from "../docker/types.ts";
import type { Run } from "../run.ts";
import type { Step } from "../system.ts";
import { envFile, isIn, type Layout } from "./layout.ts";
import { LastLines } from "./logs.ts";
import { requireSpace } from "./prepare.ts";
import { Queue } from "./queue.ts";
import { madeFromLabel, type RecipeBuild, type Recipes } from "./recipes.ts";
import { AppProblem } from "./types.ts";

const minute = 60_000;
/** On a small machine, a large project takes most of an hour. */
const limitMs = 90 * minute;
/** What a build needs besides what always has to stay free. */
const buildBytes = 3 * 1024 ** 3;

/** One version of a project or a folder. `tag` is what its image is called. */
export type SourceVersion = {
  tag: string;
  /** For a folder, it names what `Recipes.look` does. */
  commit: string;
  /** Git's name for the folder to build from. */
  folder?: string;
};

type CodeBuild = Build & { source: Source };
const isOfCode = (build: Build): build is CodeBuild => !isRecipe(build.source);
const isOfFolder = (build: Build): build is RecipeBuild =>
  isRecipe(build.source);

/** One image in the place of another one, which isn't here and can't be made again. */
export type Renewed = { image: string; from: string; to: string };

type BuildsOptions = {
  layout: Layout;
  docker: Docker;
  recipes: Recipes;
  run: Run;
  leastFreeBytes: number;
  freeBytes: () => number;
  /**
   * Hears of a build that somebody or something needs before it can go on, as a deploy does. Whoever stops
   * the build aborts the signal.
   */
  begins(app: string, build: Build, lines: LastLines): AbortSignal;
  ends(app: string): void;
  /** The versions of an image that the app has or had. */
  knownTags(app: string, image: string): string[];
  /** Those of the version that is installed. */
  installedTags(app: string, image: string): string[];
  /** Hears of an image from a folder that was built because an app needs one. */
  renewed(app: string, image: string, version: SourceVersion): void;
  /** Keeps what a build has said. */
  saveLog(app: string, job: string, lines: LastLines, secrets: string): void;
  /** Hears how each build has ended, unless somebody has stopped it. */
  ended(app: string, image: string, commit: string, problem?: string): void;
  /** Why the code of a commit didn't work a short time ago. */
  problemOf(app: string, image: string, commit: string): string | undefined;
  /** The sign-ins to some registries of the machine. */
  signIns(hosts: string[]): Promise<BuildOptions["auths"]>;
};

type Work = {
  /** Where the decrypted secrets of the app are. */
  secrets: string;
  step: Step;
  onLine?: (line: string) => void;
  signal?: AbortSignal;
  /** Nobody has asked for it now, so what didn't work a short time ago isn't tried again. */
  byItself?: boolean;
  /** The version to compare the new one with. */
  before?: string;
};

/** Somebody has ended a build early, and with it what needed the image. */
export class StoppedBuild extends AppProblem {}

/** Builds the images that the config repo names, from the code of projects and from folders of the apps. */
export class Builds {
  private readonly options: BuildsOptions;
  /** Two at once would only make both slower. */
  private readonly queue = new Queue();
  isBuilding = false;
  /** While the engine starts, nothing may take an hour. */
  mayBuild = true;

  constructor(options: BuildsOptions) {
    this.options = options;
  }

  /**
   * What names the newest version of a project. For a branch, that's the id of its commit, and otherwise
   * a tag. One small question to its server is enough. For a folder of the app, it's what that holds.
   */
  async look(
    app: string,
    source: Source | RecipeBuild,
    token?: { name?: string; secrets: string },
  ): Promise<string> {
    if ("source" in source) return await this.options.recipes.look(app, source);
    const { repo, ref } = source;
    const wanted =
      ref === newestTag
        ? ["--tags", "--refs", "--", repo]
        : ["--heads", "--", repo, `refs/heads/${ref}`];
    const out = await this.withToken(token, repo, (access) =>
      this.git(repo, ["ls-remote", "--quiet", ...wanted], {
        environment: access,
        timeoutMs: minute,
      }),
    );
    const found = out
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [commit = "", name = ""] = line.split("\t");
        return { commit, name };
      });
    if (ref !== newestTag) {
      const commit = found.find(({ name }) => name === `refs/heads/${ref}`);
      if (commit) return commit.commit;
      throw new AppProblem(`${repo} has no branch called ${ref}.`);
    }
    const tag = newestOf(
      found.map(({ name }) => name.slice("refs/tags/".length)),
    );
    if (tag) return tag;
    throw new AppProblem(
      `${repo} has no tag that is a version, such as v1.2.0.`,
    );
  }

  /** The newest version. Its code is here afterwards. For a folder, it's the one to build next. */
  async newest(
    app: string,
    build: Build,
    secrets: string,
    signal?: AbortSignal,
  ): Promise<SourceVersion> {
    if (isOfFolder(build)) {
      const { recipes, knownTags } = this.options;
      return await recipes.newest(app, build, knownTags(app, build.image));
    }
    if (!isOfCode(build)) throw new TypeError("A build needs a source.");
    const { repo, ref } = build.source;
    const token = { name: build.token, secrets };
    const wanted =
      ref === newestTag ? await this.look(app, build.source, token) : undefined;
    const folder = await this.fetch(app, build, secrets, signal);
    if (wanted) return await this.find(folder, build, wanted);
    const commit = await this.inCode(folder, [
      ...["rev-parse", "--verify", "--end-of-options"],
      `refs/heads/${ref}^{commit}`,
    ]);
    if (!commit) throw new AppProblem(`${repo} has no branch called ${ref}.`);
    const at = await this.timeOf(folder, commit);
    return { tag: tagOf(commit, new Date(at * 1000)), commit };
  }

  /** Builds the images that a version of an app needs and that aren't here, for example on a new machine. */
  async ensure(
    app: string,
    builds: Build[],
    images: string[],
    work: Work,
  ): Promise<void> {
    for (const image of new Set(images)) {
      if (!isLocalImage(image)) continue;
      if (await this.options.docker.image(image)) continue;
      const { name, tag = "" } = readImage(image);
      const build = builds.find((one) => one.image === name);
      // Docker would look for it at Docker Hub, where it could be from anybody.
      if (!build) {
        throw new AppProblem(
          `The image ${image} isn't on this machine, and app.toml doesn't say how to build it.`,
        );
      }
      if (!isOfCode(build)) {
        throw new AppProblem(
          `The image ${image} isn't on this machine anymore, and can't be made exactly the same again.`,
        );
      }
      this.requireStarted(image);
      await this.makeNeeded(app, build, work, async (signal) => {
        const folder = await this.fetch(app, build, work.secrets, signal);
        return await this.find(folder, build, tag);
      });
    }
  }

  /**
   * For images from folders that aren't here: they can't be made again as they were, so a new one takes the
   * place of each. One that is here already does, when it was made from the same and the app hasn't failed
   * with it.
   */
  async renew(
    app: string,
    builds: Build[],
    images: string[],
    {
      folder,
      isExact,
      ...work
    }: Work & {
      /** Git's name for the files of the app that have the folders of the builds. */
      folder: string;
      /** Somebody asks for just this version, so a newer one that is here isn't the answer. */
      isExact?: boolean;
    },
  ): Promise<Renewed[]> {
    const { docker, recipes, knownTags, installedTags, renewed } = this.options;
    const missing: { image: string; from: string }[] = [];
    for (const image of new Set(images.filter(isLocalImage))) {
      if (await docker.image(image)) continue;
      const { name, tag = "" } = readImage(image);
      missing.push({ image: name, from: tag });
    }
    const made: Renewed[] = [];
    for (const build of builds.filter(isOfFolder)) {
      const { image } = build;
      const own = missing.filter((one) => one.image === image);
      if (own.length === 0) continue;
      const tags = own.map(({ from }) => from);
      const isLater = (tag: string) =>
        tags.every((from) => isHigherTag(tag, from));
      const good = await recipes.good(app, image);
      const [old] = tags.filter((from) => from !== unbuiltTag);
      // Without a newer one that is installed, nobody has asked to go back. Then the image is only gone.
      const goesBack = installedTags(app, image).some(
        (tag) => isLater(tag) && good.includes(tag),
      );
      if (isExact && old && goesBack) {
        throw new AppProblem(
          `The image ${image}:${old} isn't on this machine anymore, and can't be made exactly the same again. Write ${image}:${good[0]} into compose.yaml.`,
        );
      }
      const known = [...tags, ...knownTags(app, image)];
      const version = await recipes.inVersion(app, folder, build, known);
      let to: string | undefined;
      for (const tag of good.filter(isLater)) {
        const from = await recipes.madeFrom(`${image}:${tag}`);
        if (from === version.commit) to ??= tag;
      }
      if (!to) {
        this.requireStarted(`${image}:${tags[0]}`);
        await this.makeNeeded(app, build, work, async () => version);
        renewed(app, image, version);
        to = version.tag;
      }
      made.push(...own.map((one) => ({ ...one, to: to! })));
    }
    return made;
  }

  private requireStarted(image: string): void {
    if (this.mayBuild) return;
    throw new AppProblem(
      `The image ${image} is missing. This machine builds it again in a few minutes.`,
    );
  }

  /** For whoever can't go on without the image. */
  private async makeNeeded(
    app: string,
    build: Build,
    work: Work,
    findVersion: (signal: AbortSignal) => Promise<SourceVersion>,
  ): Promise<void> {
    const { begins, ends, ended, saveLog } = this.options;
    const id = buildIdOf(build.image);
    const lines = new LastLines(id);
    const signal = begins(app, build, lines);
    let version: SourceVersion | undefined;
    try {
      version = await findVersion(signal);
      const onLine = lines.add;
      await this.make(app, build, version, { ...work, onLine, signal });
    } catch (error) {
      if (!signal.aborted) throw error;
      const text = "Somebody stopped the build.";
      // Otherwise it would begin again a few minutes later, for an app that has to start.
      if (version) ended(app, build.image, version.commit, text);
      throw new StoppedBuild(text);
    } finally {
      ends(app);
      saveLog(app, id, lines, work.secrets);
    }
  }

  /** What is new in an image, in lines for its log. Undefined when nobody can tell. */
  private async compare(
    image: string,
    before: string,
    after: string,
    signal: AbortSignal,
  ): Promise<string[] | undefined> {
    try {
      return await this.options.recipes.news(image, before, after, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      console.error(`Couldn't compare ${image}:${after}:`, error);
      return undefined;
    }
  }

  /**
   * Builds one version, after `newest` or `fetch` has got its code. With `before`, the answer says what is
   * new in it, unless nobody can tell.
   */
  async make(
    app: string,
    build: Build,
    version: SourceVersion,
    work: Work,
  ): Promise<string[] | undefined> {
    const { image } = build;
    const { step, before, byItself } = work;
    const signal = work.signal ?? new AbortController().signal;
    const known = byItself
      ? this.options.problemOf(app, image, version.commit)
      : undefined;
    // In the same words as the first time.
    if (known) {
      throw new (
        /^(The build|Somebody) /.test(known) ? AppProblem : DockerError
      )(known);
    }
    if (this.isBuilding) step("Waiting until another build is done");
    const { promise: stopped, reject } = Promise.withResolvers<never>();
    const stop = () => reject(new Error("Somebody has stopped the build."));
    signal.addEventListener("abort", stop, { once: true });
    const turn = this.queue.run(async () => {
      signal.throwIfAborted();
      // From now on, it ends by itself and tidies up.
      signal.removeEventListener("abort", stop);
      this.isBuilding = true;
      try {
        step(`Building ${version.tag}`);
        await this.makeNow(app, build, version, { ...work, signal });
        if (!before) return undefined;
        step(`Comparing it with ${before}`);
        return await this.compare(image, before, version.tag, signal);
      } finally {
        this.isBuilding = false;
      }
    });
    return await Promise.race([turn, stopped]);
  }

  private async makeNow(
    app: string,
    build: Build,
    { tag, commit, folder = "" }: SourceVersion,
    { secrets, onLine = () => {}, signal }: Work & { signal: AbortSignal },
  ): Promise<void> {
    const { layout, docker, ended, signIns, recipes } = this.options;
    const { image } = build;
    const place = join(layout.builds, `${app}.${buildIdOf(image)}.tmp`);
    await this.requireRoom(image);
    const full = new AbortController();
    const watch = this.watchDisk(full);
    let hasBegun = false;
    try {
      await rm(place, { recursive: true, force: true });
      await mkdir(place, { recursive: true, mode: 0o700 });
      const code = join(place, "code");
      if (isOfFolder(build)) await recipes.export(build, folder, code);
      else await this.export(this.folderOf(app, build), commit, code);
      const what = isOfFolder(build)
        ? `The folder ${build.source.folder}`
        : "The project";
      const dockerfile = await inside(code, dockerfileIn(code, build), what);
      const local = localImagesIn(readFileSync(dockerfile, "utf8"));
      if (local.length > 0) throw new AppProblem(whyNotLocal(local));
      const auths = await signIns(build.registries);
      const files = this.writeSecrets(build, secrets, place);
      hasBegun = true;
      await docker.build({
        image: `${image}:${tag}`,
        context: await inside(code, build.context, what),
        dockerfile,
        labels: {
          "org.opencontainers.image.version": tag,
          ...(isOfCode(build)
            ? {
                "org.opencontainers.image.revision": commit,
                "org.opencontainers.image.source": build.source.repo,
              }
            : { [madeFromLabel]: commit }),
        },
        // The cache would bring back the packages of last week.
        isFresh: isOfFolder(build),
        memory: build.memory,
        ...{ secrets: files, auths, onLine, timeoutMs: limitMs },
        signal: AbortSignal.any([signal, full.signal]),
      });
      // Somebody can stop it while the builder tidies up, and then the image is there already.
      signal.throwIfAborted();
    } catch (error) {
      if (signal.aborted) throw error;
      const isFull =
        full.signal.aborted || /no space left on device/i.test(`${error}`);
      // What is wrong before that is quickly found again.
      if (!isFull && !hasBegun) throw error;
      if (isFull) await this.makeRoom();
      const problem = isFull
        ? new AppProblem(
            "The build ended, because the disk got full. Free some space, and try again.",
          )
        : problemOf(error);
      if (problem !== error) console.error(`${app}:`, error);
      ended(app, image, commit, problem.message);
      throw problem;
    } finally {
      clearInterval(watch);
      await rm(place, { recursive: true, force: true });
    }
    ended(app, image, commit);
  }

  /** While it's built, an image can need its size twice: in the builder, and in Docker. */
  private async requireRoom(image: string): Promise<void> {
    const { layout, leastFreeBytes, docker } = this.options;
    if (leastFreeBytes === 0) return;
    const sizes = await docker.sizesOf(image);
    requireSpace(
      layout.root,
      Math.max(leastFreeBytes + buildBytes, 2 * (sizes[0] ?? 0)),
      this.options.freeBytes,
    );
  }

  /** Nobody can write anything on a full disk, so a build ends before that. */
  private watchDisk(full: AbortController): Timer {
    const { leastFreeBytes, freeBytes } = this.options;
    const look = () => {
      if (freeBytes() < leastFreeBytes) full.abort();
    };
    return setInterval(leastFreeBytes > 0 ? look : () => {}, 250);
  }

  /** What the builder has kept is the most that can go. */
  private async makeRoom(): Promise<void> {
    try {
      await this.options.docker.tidyBuilder(false);
    } catch (error) {
      console.error("Couldn't make room after a build:", error);
    }
  }

  /** Ends or removes the builder, as soon as no build runs. */
  async tidyBuilder(isNeeded: () => boolean): Promise<void> {
    try {
      await this.queue.run(() => this.options.docker.tidyBuilder(isNeeded()));
    } catch (error) {
      console.error("Couldn't tidy up the builder:", error);
    }
  }

  /**
   * Whether a version is older than the one that a tag of the image names. Tags can go away and branches
   * can go back, and nobody wants an older version as an update.
   */
  async isOlder(
    app: string,
    build: Build,
    { tag, commit }: SourceVersion,
    other: string,
  ): Promise<boolean> {
    if (!isOfCode(build) || build.source.ref === newestTag) {
      return !isHigherTag(tag, other);
    }
    const folder = this.folderOf(app, build);
    const id = commitIn(other);
    const before =
      id &&
      (await this.inCode(folder, [
        ...["rev-parse", "--quiet", "--verify", "--end-of-options"],
        `${id}^{commit}`,
      ]));
    // The branch hasn't had this one for so long that even the copy of the code has forgotten it.
    if (!before) return false;
    const isIn = async (one: string, later: string) =>
      (await this.inCode(folder, [
        ...["merge-base", "--is-ancestor", one, later],
      ])) !== undefined;
    if (await isIn(before, commit)) return false;
    if (await isIn(commit, before)) return true;
    // Somebody has written the branch anew.
    return (
      (await this.timeOf(folder, commit)) < (await this.timeOf(folder, before))
    );
  }

  private async timeOf(folder: string, commit: string): Promise<number> {
    const show = ["show", "--no-patch", "--format=%ct", commit];
    return Number(await this.inCode(folder, show));
  }

  /** The app is gone, and nobody builds it again. */
  async forget(app: string): Promise<void> {
    const { builds } = this.options.layout;
    if (!existsSync(builds)) return;
    for (const name of readdirSync(builds)) {
      // The name of an app has no dot.
      if (!name.startsWith(`${app}.`)) continue;
      await rm(join(builds, name), { recursive: true, force: true });
    }
  }

  private folderOf = (app: string, { image }: Build) =>
    join(this.options.layout.builds, `${app}.${buildIdOf(image)}.git`);

  /** Gets the branch or the tags, and nothing else that somebody could offer in the same repo. */
  private async fetch(
    app: string,
    build: CodeBuild,
    secrets: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const { repo, ref } = build.source;
    const folder = this.folderOf(app, build);
    const wanted =
      ref === newestTag
        ? "+refs/tags/*:refs/tags/*"
        : `+refs/heads/${ref}:refs/heads/${ref}`;
    const token = { name: build.token, secrets };
    const once = async () => {
      if (!existsSync(join(folder, "HEAD"))) {
        await mkdir(folder, { recursive: true, mode: 0o700 });
        await this.git(repo, ["init", "--quiet", "--bare", folder]);
      }
      await this.withToken(token, repo, (access) =>
        this.git(
          repo,
          [
            ...[`--git-dir=${folder}`, "fetch", "--quiet", "--no-tags"],
            ...["--prune", "--no-write-fetch-head", "--", repo, wanted],
          ],
          { environment: access, timeoutMs: 20 * minute, signal },
        ),
      );
    };
    try {
      await once();
    } catch (error) {
      if (!(error instanceof DamagedCopy)) throw error;
      await rm(folder, { recursive: true, force: true });
      await once();
    }
    return folder;
  }

  /** The version that a tag of an image names. It has to be one of the branch or a tag of the project. */
  private async find(
    folder: string,
    { source: { repo, ref } }: CodeBuild,
    tag: string,
  ): Promise<SourceVersion> {
    const isTag = ref === newestTag;
    const id = isTag ? `refs/tags/${tag}` : commitIn(tag);
    const commit =
      id &&
      (await this.inCode(folder, [
        ...["rev-parse", "--quiet", "--verify", "--end-of-options"],
        `${id}^{commit}`,
      ]));
    const isThere =
      commit &&
      (isTag ||
        (await this.inCode(folder, [
          ...["merge-base", "--is-ancestor", commit, `refs/heads/${ref}`],
        ])) !== undefined);
    if (isThere) return { tag, commit };
    throw new AppProblem(
      isTag
        ? `${repo} has no tag ${tag}.`
        : `The branch ${ref} of ${repo} has no commit ${tag}.`,
    );
  }

  private async export(
    folder: string,
    commit: string,
    target: string,
  ): Promise<void> {
    await mkdir(target);
    const environment = {
      GIT_INDEX_FILE: `${target}.index`,
      GIT_WORK_TREE: target,
    };
    const options = { environment, timeoutMs: 10 * minute };
    // Git never works inside of the project, whose files could tell it to start a program.
    const own = [`--git-dir=${folder}`];
    await this.git("", [...own, "read-tree", commit], options);
    await this.git(
      "",
      [
        ...[...own, "-c", "core.autocrlf=false", "-c", "core.symlinks=true"],
        ...["checkout-index", "--all", "--force"],
      ],
      options,
    );
    // Nobody but root can read what the agent writes. In an image, that would shut out the app itself.
    const { code, error } = await this.options.run(
      ["chmod", "--recursive", "go=rX", "--", target],
      { timeoutMs: 10 * minute },
    );
    if (code !== 0) throw new Error(error);
  }

  /** One file for each, because everybody on the machine can see the words of a command. */
  private writeSecrets(
    { secrets }: Build,
    from: string,
    place: string,
  ): Record<string, string> {
    const values = secrets.length > 0 ? valuesIn(from) : {};
    return Object.fromEntries(
      secrets.map((name) => {
        const file = join(place, `secret-${name}`);
        writeFileSync(file, valueOf(values, name), { mode: 0o600 });
        return [name, file];
      }),
    );
  }

  private async withToken<T>(
    token: { name?: string; secrets: string } | undefined,
    repo: string,
    work: (environment: Record<string, string>) => Promise<T>,
  ): Promise<T> {
    if (!token?.name) return await work({});
    const { builds } = this.options.layout;
    mkdirSync(builds, { recursive: true, mode: 0o700 });
    const file = join(builds, `${crypto.randomUUID()}.token.tmp`);
    const value = valueOf(valuesIn(token.secrets), token.name);
    writeFileSync(file, value, { mode: 0o600 });
    try {
      // Git asks this small script for the password, and only for the server of the repo.
      return await work({
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `credential.${new URL(repo).origin}.helper`,
        GIT_CONFIG_VALUE_0: `!f() { test "$1" = get && echo username=x-access-token && printf 'password=%s\\n' "$(cat '${file}')"; }; f`,
      });
    } finally {
      await rm(file, { force: true });
    }
  }

  /** What Git says about the code that is here. Undefined when it says no. */
  private async inCode(
    folder: string,
    command: string[],
  ): Promise<string | undefined> {
    const { code, out } = await this.start([`--git-dir=${folder}`, ...command]);
    return code === 0 ? out.trim() : undefined;
  }

  private async git(
    repo: string,
    command: string[],
    options: GitOptions = {},
  ): Promise<string> {
    const { code, out, error } = await this.start(command, options);
    if (code === 0) return out;
    if (/corrupt|bad object|loose object|not a git rep/i.test(error)) {
      throw new DamagedCopy(error.trim());
    }
    console.error(`git ${command.join(" ")}:`, error.trim());
    if (!repo) throw new AppProblem("Git can't write the code of the project.");
    if (/authentication failed|could not read|403|not found/i.test(error)) {
      throw new AppProblem(
        `${repo} isn't there, or it's private and the token for it doesn't work.`,
      );
    }
    if (/couldn't find remote ref/i.test(error)) {
      throw new AppProblem(`${repo} doesn't have what app.toml asks for.`);
    }
    throw new AppProblem(`This machine can't reach ${repo}. Try again later.`);
  }

  private start(
    command: string[],
    { environment, ...options }: GitOptions = {},
  ) {
    return this.options.run(["git", ...command], {
      ...options,
      environment: {
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "https",
        ...environment,
      },
    });
  }
}

type GitOptions = Pick<
  NonNullable<Parameters<Run>[1]>,
  "environment" | "timeoutMs" | "signal"
>;

/** It's only a copy, so a new one helps more than any repair. */
class DamagedCopy extends Error {}

const valuesIn = (folder: string) =>
  readEnv(readFileSync(join(folder, envFile), "utf8"));

function valueOf(values: Record<string, string>, name: string): string {
  const value = values[name];
  if (value) return value;
  throw new AppProblem(`secrets.env has no ${name}, and the build needs it.`);
}

/** In words for people, where Docker has none. */
function problemOf(error: unknown): Error {
  if (error instanceof OutOfMemory) return new AppProblem(error.message);
  if (error instanceof DockerError || error instanceof AppProblem) return error;
  return new AppProblem(
    `The build has no result. It may have taken longer than ${limitMs / minute} minutes.`,
  );
}

const dockerfileIn = (code: string, { dockerfile }: Build): string =>
  dockerfile ??
  recipeFiles.find((name) => existsSync(join(code, name))) ??
  recipeFiles[0]!;

/** A link in the code must not lead to a file of the machine, which would end up in the image. */
async function inside(
  top: string,
  path: string,
  what: string,
): Promise<string> {
  const real = await realpath(join(top, path)).catch(() => undefined);
  if (real && isIn(await realpath(top), real)) return real;
  throw new AppProblem(
    real
      ? `${what} has a link that leads out of it: ${path}.`
      : `${what} has no ${path}.`,
  );
}
