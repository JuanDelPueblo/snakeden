import { composeFile } from "../../config/app.ts";
import { imagesIn, putImages } from "../../config/compose-images.ts";
import { readImage } from "../../config/image.ts";
import { isHigherTag } from "../../config/source.ts";
import type { Renewed } from "./builds.ts";
import type { ConfigRepo } from "./config-repo.ts";
import type { AppStates } from "./state.ts";
import { AppProblem } from "./types.ts";

type StandIn = { image: string; to: string };

/**
 * An image from a folder of an app can't be made twice. When the one that Git names is gone, for example
 * on a new machine, another one stands in for it. From then on, this machine reads the files of the app as
 * if Git named that one, until SnakeDen has written it there. Without this, Git would seem to want the
 * image back that nobody has.
 */
export class StandIns {
  private readonly repo: ConfigRepo;
  private readonly states: AppStates;
  /** Git's name for the files with the other images, by its name for those without. */
  private readonly known = new Map<string, string>();

  constructor(repo: ConfigRepo, states: AppStates) {
    this.repo = repo;
    this.states = states;
  }

  /** What Git calls the files of an app, with the images that this machine has in them. */
  async folderFor(app: string, folder: string): Promise<string> {
    const { standIns = [] } = this.states.read(app);
    if (standIns.length === 0) return folder;
    const key = `${folder} ${JSON.stringify(standIns)}`;
    const known = this.known.get(key);
    if (known) return known;
    const text = (await this.repo.text(folder, composeFile)) ?? "";
    // Undefined for a file that nobody can change safely. Then a deploy says so, and not each look at the app.
    const next = putImages(text, changesOf(text, standIns));
    const found =
      next === undefined || next === text
        ? folder
        : await this.repo.withText(folder, composeFile, next);
    if (this.known.size > 200) this.known.clear();
    this.known.set(key, found);
    return found;
  }

  remember(app: string, renewed: Renewed[]): void {
    const { standIns = [] } = this.states.read(app);
    const names = renewed.map(({ image }) => image);
    this.states.update(app, {
      standIns: [
        ...new Map(
          renewed.map(({ image, to }) => [image, { image, to }]),
        ).values(),
        ...standIns.filter(({ image }) => !names.includes(image)),
      ],
    });
  }

  /** What SnakeDen still has to write into Git: images that run, and that Git doesn't name yet. */
  async unwritten(app: string, folder: string) {
    const { standIns = [], deployed } = this.states.read(app);
    if (standIns.length === 0) return [];
    const text = await this.repo.text(folder, composeFile);
    return changesOf(text ?? "", standIns).filter(({ image }) =>
      deployed?.services.some((one) => one.image === image),
    );
  }

  /** Git names them now, or something newer. So nothing has to stand in for anything anymore. */
  async forgetWritten(app: string, folder: string): Promise<void> {
    const { standIns = [] } = this.states.read(app);
    if (standIns.length === 0) return;
    const text = (await this.repo.text(folder, composeFile)) ?? "";
    const left = standIns.filter((one) => changesOf(text, [one]).length > 0);
    if (left.length === standIns.length) return;
    this.states.update(app, {
      standIns: left.length > 0 ? left : undefined,
    });
  }
}

/** The Compose file with other images in it. */
export function exchange(text: string, standIns: StandIn[]): string {
  const changes = changesOf(text, standIns);
  const next = putImages(text, changes);
  if (next !== undefined) return next;
  const images = [...new Set(changes.map(({ image }) => image))];
  throw new AppProblem(
    `SnakeDen can't change the version in compose.yaml. Write ${images.join(" and ")} there yourself.`,
  );
}

const changesOf = (text: string, standIns: StandIn[]) =>
  Object.entries(imagesIn(text)).flatMap(([service, before]) => {
    const { name, tag = "" } = readImage(before);
    const own = standIns.find(({ image }) => image === name);
    return own && isHigherTag(own.to, tag)
      ? [{ service, before, image: `${name}:${own.to}` }]
      : [];
  });
