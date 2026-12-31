import { type OwnState, parseOwnState } from "./protocol.ts";
import { shorten } from "./store.ts";

/** What the den takes in one message, with room for the quotes that a sealed message adds. */
const largestState = 400 * 1024;
/** How many lines of details travel for each change, and then fewer and fewer. */
const detailCounts = [100, 20, 5, 0];

/** Makes what the machine says about itself small enough to send. */
export function fitOwnState(state: OwnState): OwnState {
  const { look } = state;
  const lists = {
    shares: sound("shares", state.shares.map(withShortProblem), 200),
    exports: sound("exports", state.exports.map(withShortProblem), 200),
    snapshots: sound("snapshots", state.snapshots.map(withShortProblem), 200),
    news: sound("news", state.news, 100),
  };
  const rest = withoutStrange(state);
  for (const count of detailCounts) {
    const fitting = parseOwnState({
      ...rest,
      ...(state.problem && { problem: shorten(state.problem, 500) }),
      ...(look && {
        look: {
          ...look,
          changes: withRest(
            look.changes.map((change) => fitChange(change, count)),
          ),
          problems: look.problems.slice(0, 50).map((one) => shorten(one, 1000)),
        },
      }),
      ...lists,
      vms: sound(
        "vms",
        state.vms.map((vm) =>
          withFittingNetwork({
            ...withShortProblem(vm),
            ...(vm.states && {
              states: vm.states.slice(0, Math.max(count, 5)),
            }),
          }),
        ),
        100,
      ),
      ups: fitUps(state.ups),
    });
    if (count === 0 || sizeOf(fitting) <= largestState) return fitting;
  }
  throw new Error("Not reached.");
}

/** What is only sometimes there. Something strange in one of them must not cost the whole report. */
function withoutStrange(state: OwnState): OwnState {
  const { dns, tokens, comeback, failed, untestedDisks, trial } = state;
  const short = (all: string[]) => all.map((one) => shorten(one, 300));
  const all = {
    ...{ dns, failed },
    tokens: tokens?.slice(0, 20),
    untestedDisks: untestedDisks?.slice(0, 200).map(withShortProblem),
    trial: trial && {
      ...trial,
      titles: trial.titles.slice(0, 200).map((one) => shorten(one, 300)),
    },
    comeback: comeback && {
      ...comeback,
      missingApps: short(comeback.missingApps).slice(0, 20),
      missingVms: short(comeback.missingVms).slice(0, 20),
    },
  };
  const kept = { ...state };
  for (const [key, value] of Object.entries(all)) {
    try {
      Object.assign(kept, { [key]: value });
      if (value) parseOwnState({ ...empty, [key]: value });
    } catch (error) {
      console.error(
        `What the machine says about its ${key} doesn't fit:`,
        error,
      );
      Object.assign(kept, { [key]: undefined });
    }
  }
  return {
    ...kept,
    missingPools: state.missingPools
      .slice(0, 50)
      .map((one) => shorten(one, 100)),
  };
}

type Change = NonNullable<OwnState["look"]>["changes"][number];

function fitChange(
  { title, details = [], warning }: Change,
  count: number,
): Change {
  const rest = details.length - count;
  // Nobody should agree to something without knowing that there is more.
  const shown =
    rest <= 0
      ? details
      : count === 0
        ? ["Too much to show here."]
        : [...details.slice(0, count - 1), `And ${rest + 1} more lines.`];
  return {
    title: shorten(title, 300),
    ...(shown.length > 0 && {
      details: shown.map((line) => shorten(line, 500)),
    }),
    ...(warning && { warning: shorten(warning, 500) }),
  };
}

function withRest(changes: Change[]): Change[] {
  if (changes.length <= 200) return changes;
  const rest = changes.slice(199);
  return [
    ...changes.slice(0, 199),
    {
      title: `Make ${rest.length} more changes`,
      details: rest.slice(0, 100).map(({ title }) => title),
    },
  ];
}

/** One entry that says something strange doesn't cost the others. */
function sound<K extends "shares" | "exports" | "snapshots" | "vms" | "news">(
  key: K,
  entries: OwnState[K],
  most: number,
): OwnState[K] {
  const fitting = (entries as unknown[])
    .slice(0, most)
    .filter((entry) => fits(key, entry));
  return fitting as OwnState[K];
}

function fits(key: keyof OwnState, entry: unknown): boolean {
  try {
    parseOwnState({ ...empty, [key]: [entry] });
    return true;
  } catch (error) {
    console.error(`One of the ${key} doesn't fit:`, entry, error);
    return false;
  }
}

/** The VM itself says what its network is like, and somebody still wants to stop it. */
function withFittingNetwork(vm: OwnState["vms"][number]) {
  if (fits("vms", vm)) return vm;
  const { network: _, address: __, ...rest } = vm;
  return rest;
}

function fitUps(ups: OwnState["ups"]): OwnState["ups"] {
  if (!ups) return undefined;
  const { charge } = ups;
  const fitting = {
    ...withShortProblem(ups),
    // Some say 101 % for a moment.
    ...(charge !== undefined && { charge: Math.min(100, charge) }),
  };
  try {
    return parseOwnState({ ...empty, ups: fitting }).ups;
  } catch (error) {
    console.error("What the UPS says doesn't fit:", ups, error);
    const problem = "The UPS says something that SnakeDen doesn't understand.";
    const { power, isLow, needsNewBattery } = ups;
    return { power, isLow, needsNewBattery, problem };
  }
}

const empty = {
  ...{ now: new Date(0).toISOString(), missingPools: [], shares: [] },
  ...{ exports: [], snapshots: [], vms: [], news: [] },
};

const withShortProblem = <T extends { problem?: string }>(one: T): T =>
  one.problem ? { ...one, problem: shorten(one.problem, 500) } : one;

// Quotes and line breaks grow when the text goes into the sealed message.
const sizeOf = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(JSON.stringify(value)));
