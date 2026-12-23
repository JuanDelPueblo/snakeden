import { secretsFile } from "../../../config/app.ts";
import { contentId } from "../../../core/content-id.ts";
import type { Den } from "../../../core/den.ts";
import {
  type AppsDriver,
  Problem,
  type Progress,
  type UpdatesDriver,
} from "../../../core/drivers.ts";
import type { Unfinished } from "../../../core/operations.ts";
import type { Operation } from "../../../core/types.ts";
import { checkFinished, type Planned, type Surroundings } from "./plan.ts";
import type { Template } from "./template.ts";

/** Large images on a slow connection take a while. */
const timeoutMs = 60 * 60_000;

/** How far an install is, for the den that starts next. */
type Stage =
  /** Git may have it. */
  | { at: "git" }
  /** The machine works on it, under this id. */
  | { at: "machine"; job: string };

/** What it takes to go on with an install, or to take it back. */
type Install = {
  appId: string;
  name: string;
  /** The `contentId` of each file. */
  contents: Record<string, string>;
  driver: AppsDriver;
  git: UpdatesDriver;
};

const letters = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

/** Without characters that Compose, a shell or an address would take for something else. */
export function makePassword(length: number): string {
  // One byte has 256 values. The last few would make some letters more likely than others.
  const end = 256 - (256 % letters.length);
  let text = "";
  while (text.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length))) {
      if (byte < end && text.length < length) {
        text += letters[byte % letters.length];
      }
    }
  }
  return text;
}

export function startInstall(
  { operations }: Den,
  { plan: { appId, name }, files, secrets }: Planned,
  { firstStep, isOpenUntilThen }: Template,
  surroundings: Surroundings,
  { driver, git }: Pick<Install, "driver" | "git">,
): Operation {
  const id = appId.split("/")[1]!;
  const texts = new Map(files);
  /** Without the secrets, whose id nobody knows before the machine has encrypted them. */
  const context: Record<string, string> = {};
  return operations.start(
    {
      ...{ title: `Install ${name}`, action: "install" },
      target: { kind: "app", id: appId, name },
      timeoutMs,
      context,
      ...(firstStep && {
        firstStep: {
          text: firstStep,
          ...(isOpenUntilThen && { isOpenUntilThen }),
        },
      }),
    },
    async (progress) => {
      if (secrets.length > 0) {
        progress.step("Encrypting the passwords");
        const { text } = await driver.sealSecrets!(
          appId,
          secrets.map(({ name, value, length }) => ({
            ...{ name, value: value ?? makePassword(length) },
          })),
        );
        texts.set(secretsFile, text);
      }
      const [problem] = checkFinished(texts, id, surroundings);
      if (problem) throw new Problem(problem, 422);
      const contents = Object.fromEntries(
        [...texts].map(([path, text]) => [path, contentId(text)]),
      );
      const install = { appId, name, contents, driver, git };
      context.contents = JSON.stringify(contents);

      progress.step("Saving the app in Git");
      note(progress, { at: "git" });
      try {
        await git.addFolder({
          folder: appId,
          files: Object.fromEntries(texts),
          // A name is text from a person, and this has to stay one line.
          message: `Install ${name}`.replace(/\s+/g, " "),
        });
      } catch (error) {
        if (!(error instanceof Problem) || error.status < 500) throw error;
        // The answer may have got lost on its way back.
        throw await takeOutOfGit(install, error);
      }
      await putOnMachine(install, progress);
    },
  );
}

const note = (progress: Progress, stage: Stage) =>
  progress.continues?.(JSON.stringify(stage));

/** The steps of the machine, with its job in a form that the next den understands. */
const following = (progress: Progress): Progress => ({
  ...progress,
  continues: (job) => note(progress, { at: "machine", job }),
});

async function putOnMachine(install: Install, progress: Progress) {
  const { driver, appId, contents } = install;
  try {
    await driver.installApp!(appId, contents, following(progress));
  } catch (error) {
    throw await takeBack(install, error);
  }
}

/** After a failure: leaves nothing behind, or says what is left. */
async function takeBack(install: Install, error: unknown): Promise<unknown> {
  if (!(error instanceof Problem)) return error;
  const { driver, appId, name } = install;
  let isThere: boolean;
  try {
    isThere = await driver.hasApp!(appId);
  } catch {
    // To take it out of Git now could leave an app on the machine that nobody knows of.
    return new Problem(
      `${error.message} Git has ${name}, and nobody can tell now if it's on the machine. Open its page later, and start or remove it there.`,
      error.status,
    );
  }
  if (isThere) {
    return new Problem(
      `${error.message} ${name} is still on the machine and in Git. Look at its page.`,
      error.status,
    );
  }
  return await takeOutOfGit(install, error);
}

async function takeOutOfGit(
  { git, driver, appId, name, contents }: Install,
  error: Problem,
): Promise<Problem> {
  try {
    await git.removeFolder(
      appId,
      `Take ${name} out again, because its install failed`.replace(/\s+/g, " "),
      contents,
    );
  } catch (problem) {
    if (!(problem instanceof Problem)) throw problem;
    return new Problem(
      `${error.message} Nothing is on the machine, but Git may still have the folder ${appId}. ${problem.message}`,
      error.status,
    );
  }
  await driver.checkFiles(appId);
  return new Problem(
    `${error.message} Nothing of ${name} is left on the machine or in Git.`,
    error.status,
  );
}

/** How long a machine gets to come back after a restart of the den. */
const patienceMs = 5 * 60_000;

/** Goes on with an install that began under the den before this one. */
export async function resumeInstall(
  { job, context, target }: Unfinished,
  driver: AppsDriver,
  git: UpdatesDriver | undefined,
  progress: Progress,
): Promise<void> {
  const { id: appId, name } = target;
  const stage = JSON.parse(job) as Stage;
  const contents = JSON.parse(context.contents ?? "{}") as Install["contents"];
  if (!git) {
    throw new Problem(
      `SnakeDen isn't connected to GitHub anymore. Look for ${appId} there.`,
    );
  }
  const install = { appId, name, contents, driver, git };
  if (stage.at === "machine") {
    try {
      await driver.resumeChange!(appId, stage.job, following(progress));
    } catch (error) {
      throw await takeBack(install, error);
    }
    return;
  }
  const { files } = await git.readConfig((path) =>
    path.startsWith(`${appId}/`),
  );
  const isInGit = Object.entries(contents).every(([path, id]) => {
    const text = files.get(`${appId}/${path}`);
    return text !== undefined && contentId(text) === id;
  });
  if (!isInGit) {
    throw new Problem(
      `SnakeDen restarted before ${name} was in Git, so nothing was installed. Try again.`,
    );
  }
  const end = Date.now() + patienceMs;
  while (Date.now() < end) {
    const isReady = await driver.hasApp!(appId).then(
      () => true,
      () => false,
    );
    if (isReady) break;
    await Bun.sleep(1000);
  }
  await putOnMachine(install, progress);
}
