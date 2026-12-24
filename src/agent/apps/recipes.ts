import { type Build, readAppSettings } from "../../config/app-settings.ts";
import { composeFile, secretsFile, settingsFile } from "../../config/app.ts";
import { imagesIn } from "../../config/compose-images.ts";
import { readImage } from "../../config/image.ts";
import {
  isHigherTag,
  nextRecipeTag,
  type Recipe,
} from "../../config/source.ts";
import { newsIn } from "../docker/contents.ts";
import type { Docker } from "../docker/types.ts";
import type { SourceVersion } from "./builds.ts";
import type { ConfigRepo } from "./config-repo.ts";
import { AppProblem } from "./types.ts";

export type RecipeBuild = Build & { source: Recipe };

type RecipesOptions = {
  repo: ConfigRepo;
  machine: string;
  docker: Docker;
  /** Git's name for the files of an app as they are installed. */
  installed(app: string): string | undefined;
  /** What the newest image was made from that a build has made for an app. */
  last(app: string, image: string): Partial<SourceVersion> | undefined;
  /** Whether an app didn't work with an image. */
  isBad(app: string, image: string): boolean;
};

/** Each image says there what it was made from, so it goes wherever the image goes. */
export const madeFromLabel = "io.snakeden.made-from";

/** All of its settings that say something about the image. */
const settingsOf = ({ source, dockerfile, secrets, registries }: RecipeBuild) =>
  JSON.stringify([source.folder, dockerfile, secrets, registries]);

/**
 * Builds whose Dockerfile is in a folder of the app itself, in the config repo. Such a folder hardly ever
 * changes, and yet its image is another one next week, because of what it downloads.
 */
export class Recipes {
  private readonly options: RecipesOptions;

  constructor(options: RecipesOptions) {
    this.options = options;
  }

  /**
   * Names what an image is made from now: the content of the folder on the main branch, as far as this
   * machine has seen it, and the settings of the build.
   */
  async look(app: string, build: RecipeBuild): Promise<string> {
    return nameOf(await this.folderNow(app, build), build);
  }

  /**
   * Git's name for the folder to build from. While Git has other settings for the build that aren't installed
   * yet, the last one that was built with those of now counts, or else the installed one. A new one can need
   * the new settings.
   */
  private async folderNow(app: string, build: RecipeBuild): Promise<string> {
    const { repo, machine } = this.options;
    const { folder } = build.source;
    const place = `${machine}/${app}`;
    const head = await repo.head();
    const files = head && (await repo.folderAt(head, place));
    const text = files && (await repo.text(files, settingsFile));
    const next = readAppSettings(text ?? "", () => {}).builds.find(
      ({ image }) => image === build.image,
    ) as RecipeBuild | undefined;
    const isSame =
      next?.source.folder !== undefined &&
      settingsOf(next) === settingsOf(build) &&
      next.memory === build.memory;
    const kept = isSame ? undefined : await this.folderBefore(app, build);
    const found = kept ?? (files && (await repo.folderAt(files, folder)));
    if (found) return found;
    throw new AppProblem(`The config repo has no folder ${place}/${folder}.`);
  }

  private async folderBefore(
    app: string,
    build: RecipeBuild,
  ): Promise<string | undefined> {
    const { repo, installed, last } = this.options;
    const { folder, commit } = last(app, build.image) ?? {};
    if (
      folder &&
      nameOf(folder, build) === commit &&
      (await repo.has(folder))
    ) {
      return folder;
    }
    const files = installed(app);
    return files && (await repo.folderAt(files, build.source.folder));
  }

  /** The version that comes next. Nobody knows yet whether it will be any different. */
  async newest(
    app: string,
    build: RecipeBuild,
    known: string[],
  ): Promise<SourceVersion> {
    const { repo, machine } = this.options;
    await repo.fetch();
    const folder = await this.folderNow(app, build);
    const head = await repo.head();
    const inGit = await repo.text(head!, `${machine}/${app}/${composeFile}`);
    const tags = Object.values(imagesIn(inGit ?? ""))
      .map(readImage)
      .flatMap(({ name, tag }) => (name === build.image && tag ? [tag] : []));
    return await this.next(build, folder, [...known, ...tags]);
  }

  /** The same from the files of one version of the app, as long as this machine has them. */
  async inVersion(
    app: string,
    files: string,
    build: RecipeBuild,
    known: string[],
  ): Promise<SourceVersion> {
    const folder =
      (await this.options.repo.folderAt(files, build.source.folder)) ??
      (await this.folderNow(app, build));
    return await this.next(build, folder, known);
  }

  private async next(build: RecipeBuild, folder: string, known: string[]) {
    const all = [
      ...known,
      ...(await this.options.docker.versionsOf(build.image)),
    ];
    const tag = nextRecipeTag(all, new Date());
    return { tag, commit: nameOf(folder, build), folder };
  }

  /** The versions that are on this machine and that the app didn't fail with, the newest first. */
  async good(app: string, image: string): Promise<string[]> {
    const { docker, isBad } = this.options;
    const all = await docker.versionsOf(image);
    return all
      .filter((tag) => !isBad(app, `${image}:${tag}`))
      .sort((a, b) => (isHigherTag(a, b) ? -1 : 1));
  }

  /** What an image was made from. Undefined when it isn't here. */
  async madeFrom(image: string): Promise<string | undefined> {
    return (await this.options.docker.image(image))?.labels?.[madeFromLabel];
  }

  async export(
    { source: { folder } }: RecipeBuild,
    id: string,
    target: string,
  ): Promise<void> {
    // The checks have only seen the folder of the version that is installed.
    const files = await this.options.repo.filesIn(id);
    const secret = files.find((path) => path.split("/").at(-1) === secretsFile);
    if (secret) {
      throw new AppProblem(
        `${folder}/${secret} would end up in the image. Move its values to ${secretsFile} of the app, and name them under "secrets".`,
      );
    }
    await this.options.repo.export(id, target, `the folder ${folder}`);
  }

  /** What is new in an image, in lines for its log. Empty for nothing, and undefined when nobody can tell. */
  async news(
    image: string,
    before: string,
    after: string,
    signal: AbortSignal,
  ): Promise<string[] | undefined> {
    const { docker } = this.options;
    const old = await docker.contentsOf(`${image}:${before}`, signal);
    const now = await docker.contentsOf(`${image}:${after}`, signal);
    return old && now && newsIn(old, now);
  }
}

/** In the form of Git's own names, because that's what the version of a project has. */
const nameOf = (folder: string, build: RecipeBuild): string =>
  new Bun.CryptoHasher("sha1")
    .update(`${folder} ${settingsOf(build)}`)
    .digest("hex");
