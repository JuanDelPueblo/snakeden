import {
  type GitChange,
  PartlyDone,
  Problem,
  type Progress,
} from "../../../core/drivers.ts";
import { hideInLog, logError } from "../../../core/log.ts";
import type { Operation } from "../../../core/types.ts";
import {
  type Context,
  findApp,
  needRecord,
  oneLine,
  refuseBusy,
  startFor,
  startSteps,
} from "./context.ts";
import {
  filesFor,
  makePlan,
  needInstaller,
  problemWithValue,
  readOnce,
  WrongAnswers,
} from "./plan.ts";
import { type AppRecord, type Made, pathOf } from "./records.ts";
import type { AnswerMistake, InstallRequest } from "./shared.ts";

/** Typed passwords, by the names that the Compose file uses. They exist only in memory. */
type Passwords = Record<string, string>;

export async function startInstall(
  context: Context,
  request: InstallRequest,
  seen: string,
): Promise<Operation> {
  const { den, records } = context;
  const planned = await makePlan(den, records, request);
  if (planned.plan.id !== seen) {
    throw new Problem(
      "Something has changed since you looked at this. Look at it again before you install it.",
      409,
    );
  }
  const { made, title, icon, passwords } = planned;
  const id = `${request.machine}/${request.name}`;
  hide(passwords);
  // Nothing waits from here on, so nobody can take the name in between.
  refuseBusy(context, id);
  const before = records.get(id);
  if (before ? before.made?.mark !== made.mark : planned.plan.usesKept) {
    throw new Problem("This name was taken just now. Look at it again.", 409);
  }
  if (before && !records.isLeft(before)) {
    throw new Problem("This app is being installed already.", 409);
  }
  // Choosing the app again also means the version that comes with it.
  records.allow(id);
  // What came before was about another start of this app, and its data moves on now.
  records.endNotes(id);
  records.save({
    id,
    machineId: request.machine,
    name: request.name,
    title,
    icon,
    since: new Date().toISOString(),
    stage: "installing",
    has: before?.has.filter((one) => one === "data" || one === "secrets") ?? [],
    made,
    // Until the app runs, the data is still what these have written.
    images: before?.images,
    dataBytes: before?.dataBytes,
    // What was done before is in the data, such as an account.
    ...(before?.firstStepIsDone &&
      before.has.includes("data") && { firstStepIsDone: true }),
  });
  return begin(context, id, title, passwords, false);
}

/** Goes on with an install that stopped. Every step runs again and finds what is there. */
export async function continueInstall(
  context: Context,
  id: string,
  answers: Record<string, string>,
): Promise<Operation> {
  refuseBusy(context, id);
  const { title, machineId, made } = needInstall(context, id);
  const { installs } = needInstaller(context.den, machineId);
  const passwords: Passwords = {};
  if (made.chosen.length > 0) {
    const names = made.chosen.map(({ name }) => made.secrets[name]!);
    const stored = await installs.findSecrets(names, made.mark);
    if (made.hasSecrets && !names.every((name) => stored.has(name))) {
      // Someone deleted one, so the page has to ask for it again.
      delete made.hasSecrets;
      context.records.save({ ...needInstall(context, id), made });
    }
    const mistakes: AnswerMistake[] = [];
    for (const { id: question, name } of made.chosen) {
      const value = answers[question];
      if (value === undefined && stored.has(made.secrets[name]!)) continue;
      const problem =
        problemWithValue(value) ??
        // The questions of the catalog ask for this much.
        (made.template && value!.length < 8
          ? "Use at least 8 characters."
          : undefined) ??
        installs.secretProblem?.(value!);
      if (problem) mistakes.push({ field: question, text: problem });
      else passwords[name] = value!;
    }
    if (mistakes.length > 0) throw new WrongAnswers(mistakes);
  }
  hide(passwords);
  return begin(context, id, title, passwords, true);
}

/** Hiding a very short one would hide half of the log. */
const shortestHidden = 4;

/** A system can write a password in its error as it would be in JSON, even twice, or in an address. */
function hide(passwords: Passwords): void {
  const escape = (text: string) => JSON.stringify(text).slice(1, -1);
  hideInLog(
    Object.values(passwords)
      .filter((value) => value.length >= shortestHidden)
      .flatMap((value) => [
        escape(escape(value)),
        escape(value),
        encodeURIComponent(value),
        value,
      ]),
  );
}

function needInstall(context: Context, id: string): AppRecord & { made: Made } {
  const record = needRecord(context, id);
  const { made, stage, title } = record;
  if (stage !== "installing" || !made) {
    throw new Problem(`${title} has no install to go on with.`, 409);
  }
  return { ...record, made };
}

function begin(
  context: Context,
  id: string,
  title: string,
  passwords: Passwords,
  isAgain: boolean,
): Operation {
  return startFor(
    context,
    { id, title },
    { title: `Install ${title}`, action: "install" },
    async (progress) => {
      await install(context, id, passwords, isAgain, progress);
      await checkAddress(context, id, progress);
    },
  );
}

async function install(
  context: Context,
  id: string,
  passwords: Passwords,
  isAgain: boolean,
  progress: Progress,
): Promise<void> {
  const { records, den } = context;
  const { machineId, name, title, made } = needInstall(context, id);
  const { installs, git } = needInstaller(den, machineId);

  /** Written before each step, so that nothing exists without being in here. */
  const change = (
    begun: AppRecord["has"][number] | undefined,
    more: Partial<Made> = {},
  ) => {
    const record = needInstall(context, id);
    const has = new Set(record.has);
    if (begun) has.add(begun);
    Object.assign(made, more);
    records.save({ ...record, has: [...has], made });
  };

  if (made.random.length + made.chosen.length > 0) {
    progress.step("Saving the passwords");
    change("secrets");
    await saveSecrets();
    change("secrets", { hasSecrets: true });
  }

  if (made.data) {
    progress.step("Making the folder for its data");
    const isFirst = !needInstall(context, id).has.includes("data");
    change("data");
    try {
      await makeData(made.data);
    } catch (error) {
      const isRefused = error instanceof Problem && error.status === 409;
      // Something else is there, and a removal must not take that for the data of this app.
      if (isFirst && isRefused && !made.data.apart) {
        const record = needInstall(context, id);
        const has = record.has.filter((one) => one !== "data");
        records.save({ ...record, has });
      }
      throw error;
    }
  }

  progress.step("Saving it to Git");
  change("files");
  const commit = await git.commit(await findChanges(), `Add ${oneLine(title)}`);
  change("files", { commit });

  const steps = startSteps(progress, title);
  const app = findApp(context, id);
  if (app && records.isForeign(needInstall(context, id), app)) {
    throw new Problem(
      `There's another app named ${name} by now, which SnakeDen didn't make. Remove this install and choose another name.`,
      409,
    );
  }
  change("app");
  await installs.add(
    { machineId, name },
    (other) => git.hasCommit(commit, other),
    steps,
  );
  change("app", { hasStarted: true });
  records.save({
    ...needInstall(context, id),
    stage: "installed",
    since: new Date().toISOString(),
  });

  async function saveSecrets() {
    const { mark, secrets, random, chosen } = made;
    const wanted = [...random, ...chosen].map((one) => secrets[one.name]!);
    // A person who types a password again means that one. Nothing has used the first one yet.
    const replaced =
      isAgain && !made.hasSecrets
        ? Object.keys(passwords).map((one) => secrets[one]!)
        : [];
    const stored = await installs.findSecrets(wanted, mark);
    const foreign = wanted.find((one) => stored.get(one) === false);
    if (foreign) {
      throw new Problem(
        `There's another password with the name ${foreign} already. Remove this install and choose another name for the app.`,
        409,
      );
    }
    const old = replaced.filter((one) => stored.has(one));
    if (old.length > 0) await installs.removeSecrets(old, mark);
    const isMissing = (one: string) => !stored.has(one) || old.includes(one);

    const values: Record<string, string> = {};
    for (const one of random) {
      if (isMissing(secrets[one.name]!)) {
        values[secrets[one.name]!] = randomText(one.length);
      }
    }
    for (const one of chosen) {
      if (!isMissing(secrets[one.name]!)) continue;
      const value = passwords[one.name];
      if (!value) {
        throw new Problem(`Type this password again: ${one.label}`, 409);
      }
      values[secrets[one.name]!] = value;
    }
    if (Object.keys(values).length === 0) return;
    hide(values);
    try {
      await installs.addSecrets(values, mark);
    } catch (error) {
      // What a system says about a refused password can repeat it, in any spelling.
      const canLog = Object.values(values).every(
        (value) => value.length >= shortestHidden,
      );
      logError(
        `Couldn't save the passwords of ${title}`,
        canLog ? error : "The reason may contain a short password.",
      );
      throw new Problem(
        "The passwords couldn't be saved. The server log has the details.",
      );
    }
  }

  async function makeData(data: NonNullable<Made["data"]>) {
    const { mark } = made;
    const { place, path, folders, owner, job } = data;
    if (place !== undefined) {
      const storage = den.state.findStorage(machineId);
      if (!storage) {
        throw new Problem(
          "The storage system for its data isn't connected anymore.",
          409,
        );
      }
      const apart = await storage.makeData(place, name, mark);
      // The Compose file and Git already say where it is.
      if (apart.path !== path) {
        throw new Problem(
          `The folder for its data is at ${apart.path} and not at ${path}. Remove this install and start again.`,
          409,
        );
      }
      change("data", { data: { ...data, apart } });
    }
    await installs.runFolderJob(machineId, job, {
      kind: "make",
      path,
      mark,
      folders,
      owner,
    });
    change("data", { data: { ...made.data!, isMade: true } });
  }

  async function findChanges(): Promise<GitChange[]> {
    const { composeFile: file, compose, secrets } = made;
    const read = readOnce(git);
    const own = await read(file);
    if (own?.text === compose) {
      // The files came in one commit, so the others are there too. Someone may have changed them since.
      return [{ file, seen: own.version, text: compose }];
    }
    if (own && made.commit) {
      // Someone has corrected the settings since the den put them there.
      change("files", { compose: own.text });
      return [{ file, seen: own.version, text: own.text }];
    }
    if (own) {
      throw new Problem(
        `Git has another file ${pathOf(file)} by now. Look at it, or remove this install.`,
        409,
      );
    }
    const files = await filesFor(installs, read, {
      machineId,
      name,
      compose,
      composeFile: file,
      secrets,
    });
    return files.map(({ before: _, ...one }) => one);
  }
}

const letters =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function randomText(length: number): string {
  let text = "";
  while (text.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length))) {
      // 248 is the last multiple of 62 in a byte. Anything above would favour some letters.
      if (byte < 248 && text.length < length) text += letters[byte % 62];
    }
  }
  return text;
}

/** The install is done by now. A missing name or certificate is something that only a person can solve. */
async function checkAddress(
  { den, records, ask, patience }: Context,
  id: string,
  progress: Progress,
): Promise<void> {
  const { title, machineId, made } = records.get(id) ?? {};
  if (!made?.url) return;
  progress.step("Checking its address");
  const end = Date.now() + patience.forMs;
  for (;;) {
    const status = await ask(made.url).catch(() => undefined);
    // Whatever passes requests on says 404 until it knows the app.
    if (status !== undefined && status < 500 && status !== 404) return;
    if (Date.now() >= end) break;
    await Bun.sleep(patience.everyMs);
  }
  const { host, port } = new URL(made.url);
  const machine = den.state.read().machines.find((one) => one.id === machineId);
  throw new PartlyDone(
    `${title} was installed, but its address doesn't work yet`,
    `${title} runs, but nothing answers at ${host} yet. ${
      port
        ? "Check that this is the machine's address and that nothing blocks the number."
        : `Check that the name leads to ${machine?.name ?? "its machine"}.`
    }`,
  );
}

/** Any answer counts, also one that leads to a login somewhere else. */
export async function askAddress(url: string): Promise<number | undefined> {
  const response = await fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  await response.body?.cancel();
  return response.status;
}
