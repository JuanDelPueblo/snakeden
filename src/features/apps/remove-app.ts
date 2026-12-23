import type { Den } from "../../core/den.ts";
import {
  type AppsDriver,
  PartlyDone,
  Problem,
  type Progress,
  type UpdatesDriver,
} from "../../core/drivers.ts";
import type { App, Operation } from "../../core/types.ts";

const minute = 60_000;

/** Takes an app off its machine and, unless somebody wants to keep it there, out of Git. */
export function startRemoval(
  { operations }: Den,
  app: App,
  driver: AppsDriver,
  { keepData, git }: { keepData: boolean; git?: UpdatesDriver },
): Operation {
  const { id, name, installed } = app;
  return operations.start(
    {
      ...{ title: `Remove ${name}`, action: "remove" },
      target: { kind: "app", id, name },
      timeoutMs: 10 * minute,
      context: git ? { fromGit: "yes" } : {},
    },
    async (progress) => {
      if (installed) {
        await driver.removeApp!(id, { keepData, installed }, progress);
      }
      if (git) await takeOutOfGit(app, driver, git, progress);
    },
  );
}

/** The last part of a removal. The app isn't on its machine anymore. */
export async function takeOutOfGit(
  { id, name }: Pick<App, "id" | "name">,
  driver: AppsDriver,
  git: UpdatesDriver,
  progress: Progress,
): Promise<void> {
  progress.step("Taking it out of Git");
  try {
    // A name can come from a label, and this has to stay one line.
    await git.removeFolder(id, `Remove ${name}`.replace(/\s+/g, " "));
  } catch (error) {
    if (!(error instanceof Problem)) throw error;
    throw new PartlyDone(
      `${name} is off the machine, but Git still has it`,
      `${error.message} Remove it once more on its page.`,
    );
  }
  await driver.checkFiles(id);
}
