import type { Build } from "../../config/app-settings.ts";
import { composeFile, secretsFile } from "../../config/app.ts";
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

/**
 * Builds whose Dockerfile is in a folder of the app itself, in the config repo. Such a folder hardly ever
 * changes, and yet its image is another one next week, because of what it downloads.
 */
export class Recipes {
  private readonly repo: ConfigRepo;
  private readonly machine: string;
  private readonly docker: Docker;

  constructor(options: { repo: ConfigRepo; machine: string; docker: Docker }) {
    this.repo = options.repo;
    this.machine = options.machine;
    this.docker = options.docker;
  }

  /** What names the content of the folder on the main branch, as far as this machine has seen it. */
  async look(app: string, { folder }: Recipe): Promise<string> {
    const head = await this.repo.head();
    const place = `${this.machine}/${app}/${folder}`;
    const found = head && (await this.repo.folderAt(head, place));
    if (found) return found;
    throw new AppProblem(`The config repo has no folder ${place}.`);
  }

  /** The version that comes next. Nobody knows yet whether it will be any different. */
  async newest(
    app: string,
    { image, source }: RecipeBuild,
    known: string[],
  ): Promise<SourceVersion> {
    await this.repo.fetch();
    const commit = await this.look(app, source);
    const head = await this.repo.head();
    const inGit = await this.repo.text(
      head!,
      `${this.machine}/${app}/${composeFile}`,
    );
    const tags = Object.values(imagesIn(inGit ?? ""))
      .map(readImage)
      .flatMap(({ name, tag }) => (name === image && tag ? [tag] : []));
    return await this.next(image, commit, [...known, ...tags]);
  }

  /** The same from the files of one version of the app. */
  async inVersion(
    folder: string,
    { image, source }: RecipeBuild,
    known: string[],
  ): Promise<SourceVersion> {
    const commit = await this.repo.folderAt(folder, source.folder);
    if (!commit) {
      throw new AppProblem(
        `This version of the app has no folder ${source.folder}.`,
      );
    }
    return await this.next(image, commit, known);
  }

  private async next(image: string, commit: string, known: string[]) {
    const all = [...known, ...(await this.docker.versionsOf(image))];
    return { tag: nextRecipeTag(all, new Date()), commit };
  }

  /** The newest one that is on this machine. */
  async highest(image: string): Promise<string | undefined> {
    const all = await this.docker.versionsOf(image);
    return all.sort((a, b) => (isHigherTag(a, b) ? -1 : 1))[0];
  }

  async export(
    { source: { folder } }: RecipeBuild,
    id: string,
    target: string,
  ): Promise<void> {
    // The checks have only seen the folder of the version that is installed.
    const files = await this.repo.filesIn(id);
    const secret = files.find((path) => path.split("/").at(-1) === secretsFile);
    if (secret) {
      throw new AppProblem(
        `${folder}/${secret} would end up in the image. Move its values to ${secretsFile} of the app, and name them under "secrets".`,
      );
    }
    await this.repo.export(id, target, `the folder ${folder}`);
  }

  /** What is new in an image, in lines for its log. Empty for nothing, and undefined when nobody can tell. */
  async news(
    image: string,
    before: string,
    after: string,
    signal: AbortSignal,
  ): Promise<string[] | undefined> {
    const old = await this.docker.contentsOf(`${image}:${before}`, signal);
    const now = await this.docker.contentsOf(`${image}:${after}`, signal);
    return old && now && newsIn(old, now);
  }
}
