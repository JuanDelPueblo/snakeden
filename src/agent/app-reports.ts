import { type AppReport, newestOf } from "./apps/types.ts";
import { mostMistakes } from "./mistakes.ts";
import { type AppsState, parseApps } from "./protocol.ts";
import type { Main } from "./read-main.ts";
import { shorten } from "./store.ts";

/** What the den takes in one message, with room for the quotes that a sealed message adds. */
const largestState = 400 * 1024;
/** How much of the differences travels for one app, and then with less and less room. */
const diffSizes = [100_000, 30_000, 8_000, 0];
const keptResults = 10;

type State = Omit<AppsState, "apps"> & {
  apps: AppReport[];
  /** By app. */
  files: Main["files"];
};

/**
 * Makes a report of all apps small enough to send. Long differences go first, and then the history. One
 * app that says something strange doesn't cost the others.
 */
export function fitApps({ files, ...state }: State): AppsState {
  const all = state.apps.slice(0, 300);
  const nextRuns = sound("nextRuns", state.nextRuns, 500);
  const mistakes =
    state.mistakes && sound("mistakes", state.mistakes, mostMistakes);
  let results = keptResults;
  for (const longest of diffSizes) {
    if (longest === 0) results = 1;
    const apps = all.map((app) =>
      fitOne(app, files.get(app.id), longest, results),
    );
    const fitting = { ...state, nextRuns, apps, ...(mistakes && { mistakes }) };
    if (sizeOf(fitting) <= largestState) return fitting;
  }
  // Hundreds of apps with everything at its limit. Knowing each one a little is better than nothing.
  return {
    ...{ ...state, nextRuns: [], apps: all.map(briefly) },
    ...(mistakes && { mistakes: mistakes.slice(0, 5) }),
  };
}

/** One entry that says something strange doesn't cost the others, or the whole report. */
function sound<K extends "nextRuns" | "mistakes">(
  key: K,
  entries: NonNullable<AppsState[K]>,
  most: number,
): NonNullable<AppsState[K]> {
  const fitting = (entries as unknown[]).slice(0, most).filter((entry) => {
    try {
      const now = new Date().toISOString();
      parseApps({ now, apps: [], nextRuns: [], [key]: [entry] });
      return true;
    } catch (error) {
      console.error(`One of the ${key} doesn't fit:`, error);
      return false;
    }
  });
  return fitting as NonNullable<AppsState[K]>;
}

function fitOne(
  app: AppReport,
  own: { path: string; id: string }[] | undefined,
  longestDiff: number,
  results: number,
): AppsState["apps"][number] {
  let left = longestDiff;
  const changed = app.changes?.files.slice(0, 500).map(({ diff, ...file }) => {
    if (diff === undefined || diff.length > left) return file;
    left -= diff.length;
    return { ...file, diff };
  });
  const fitting = {
    ...app,
    ...(app.changes && { changes: { ...app.changes, files: changed! } }),
    files: own?.slice(0, 200),
    snapshots: app.snapshots.slice(0, 20),
    history: newestOf(app.history, results),
  };
  try {
    return parseOne(fitting);
  } catch (error) {
    console.error(`The report of ${app.id} doesn't fit:`, error);
    return briefly(app);
  }
}

const parseOne = (app: unknown) =>
  parseApps({ now: new Date().toISOString(), apps: [app], nextRuns: [] })
    .apps[0]!;

const briefly = ({ id, state, about, deployed }: AppReport) =>
  parseOne({
    ...{ id, state, services: [], snapshots: [], history: [] },
    about: {
      name: shorten(about.name, 100),
      ...{ links: [], jobs: [], updates: about.updates },
    },
    ...(deployed && { deployed }),
    problem: "This machine can't say more about this app.",
  });

// Quotes and line breaks grow when the text goes into the sealed message.
const sizeOf = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(JSON.stringify(value)));
