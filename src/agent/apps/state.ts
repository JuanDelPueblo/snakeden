import { existsSync, readdirSync } from "node:fs";
import {
  exactly,
  flag,
  list,
  object,
  oneOf,
  optional,
  type Shape,
  text,
  whole,
} from "../shape.ts";
import { recordedRecovery } from "../protocol.ts";
import { readJson, writeSafely } from "../store.ts";
import type { Layout } from "./layout.ts";
import { isName } from "../../config/files.ts";
import type { About } from "../../config/plan.ts";
import { isRecipe, type Recipe, type Source } from "../../config/source.ts";
import { AppProblem, type AppResult, newestOf } from "./types.ts";

const keptResults = 30;
const keptFailures = 20;

const word = text(300);
const path = text(4096);
const sentences = text(2000);
const port = whole(0, 65_535);

const isTrue: Shape<true> = (value) => oneOf("true")(String(value)) && true;
const source = object({ repo: sentences, ref: word });
const recipe = object({ folder: path });
/** A build has one of the two. */
const buildSource: Shape<Source | Recipe> = (value) =>
  isRecipe(value as Recipe) ? recipe(value) : source(value);
const parseBuilds: Shape<NonNullable<About["jobs"][number]["builds"]>> = (
  value,
) => ({ ...object({ image: word })(value), ...buildSource(value) });
const parseAbout: Shape<About> = object({
  name: word,
  description: optional(sentences),
  icon: optional(sentences),
  group: optional(word),
  links: list(object({ label: word, url: sentences })),
  updates: oneOf("ask", "auto"),
  jobs: list(
    object({
      name: word,
      service: word,
      schedule: optional(word),
      source: optional(source),
      builds: optional(parseBuilds),
      isOff: optional(isTrue),
      runs: optional(
        object({ in: word, command: exactly(8000), user: optional(word) }),
      ),
    }),
  ),
});

const owner = object({ user: whole(), group: whole() });

/**
 * A version of an app, with all that is needed to start it again. States and snapshots outlive updates of
 * the agent, so whatever gets added here must be optional.
 */
export const parseVersion = object({
  commit: word,
  /** What the folder held, whichever commit it came from. */
  folder: word,
  /** When it was deployed. */
  at: word,
  about: parseAbout,
  needs: list(path),
  ports: list(
    object({ from: port, to: port, protocol: oneOf("tcp", "udp") }),
    1000,
  ),
  addresses: list(
    object({ host: word, path: sentences, server: optional(sentences) }),
    1000,
  ),
  services: list(
    object({
      name: word,
      role: oneOf("service", "once", "job"),
      image: sentences,
    }),
  ),
  /** Folders in its data and its cache that it mounts, and who owns new ones. */
  folders: list(
    object({
      in: oneOf("APP_DATA", "APP_CACHE"),
      path,
      /** The services that mount it. Those that can write to it come first. */
      uses: optional(
        list(
          object({
            image: sentences,
            target: path,
            /** As the Compose file says, when it's a number. */
            user: optional(owner),
            /** The same for the image. */
            imageUser: optional(owner),
          }),
        ),
      ),
    }),
    1000,
  ),
  owner: optional(owner),
  /** How to make the images that no registry has. */
  builds: optional(
    list(
      object({
        ...{ name: word, image: word, source: buildSource },
        ...{ dockerfile: optional(path), context: path },
        schedule: optional(word),
        memory: optional(whole()),
        isByHand: optional(flag),
        isOff: optional(isTrue),
        token: optional(word),
        secrets: list(word),
        registries: list(word),
      }),
    ),
  ),
  /** It is what listens where Traefik does. */
  isTraefik: flag,
});
export type Version = ReturnType<typeof parseVersion>;

const parseChange = object({
  id: word,
  action: oneOf("deploy", "undo", "restore", "remove"),
  startedAt: word,
  /**
   * "untouched": everything is as it was before, except that the app may not run.
   * "switching": what was before is complete in the snapshot, and everything else can be half done.
   * "proven": the new version has worked. Only cleaning up is left.
   * "removing": it goes away, whatever happens.
   */
  phase: oneOf("untouched", "switching", "proven", "removing"),
  /** The one from before the change. */
  snapshot: optional(word),
  /** What gets installed. */
  version: optional(parseVersion),
  /** The snapshot that an undo goes back to. */
  from: optional(word),
  /** The data to put in the place of the app's. */
  data: optional(path),
  /** The files and secrets that are deployed stay. */
  keepsFiles: optional(flag),
  /** Where the data goes that is there. Without it, the data is deleted. */
  keepDataIn: optional(path),
  /** Images that take the place of those in the files, because those are gone. See `StandIns`. */
  renewed: optional(list(object({ image: word, from: word, to: word }))),
  /** Git's name for the files as somebody has asked for them, where `renewed` has changed them. */
  asked: optional(word),
  /** Why it is being taken back. */
  why: optional(sentences),
  failedAt: optional(word),
  /** Why it could be neither finished nor taken back. It's tried again later. */
  stuck: optional(sentences),
});
/** Written down before anything happens, so that a change can be finished or taken back after a kill. */
export type Change = ReturnType<typeof parseChange>;

const parseResult: Shape<AppResult> = object({
  id: word,
  app: word,
  action: oneOf(
    "deploy",
    "start",
    "stop",
    "restart",
    "remove",
    "undo",
    "restore",
    "job",
  ),
  startedAt: word,
  endedAt: word,
  succeeded: flag,
  message: optional(sentences),
  step: optional(word),
  recovery: optional(recordedRecovery),
  commit: optional(word),
  job: optional(word),
  stopped: optional(isTrue),
  snapshot: optional(word),
});

const parseState = object({
  deployed: optional(parseVersion),
  /** Somebody has stopped it. */
  stopped: optional(flag),
  /** It is being stopped to be started again. */
  restarts: optional(flag),
  /** Why it doesn't run, although it should. It's started again when that may have changed. */
  down: optional(
    object({
      id: word,
      why: sentences,
      /** The mount point that was missing. */
      mount: optional(path),
    }),
  ),
  change: optional(parseChange),
  /** Versions that aren't installed again by themselves, newest first. */
  failed: list(object({ folder: word, at: word, message: sentences })),
  /** Newest first. */
  history: list(parseResult),
  /**
   * What an automation has found as the newest version and built, by the id of the build, newest first. An
   * older version that was built again, for example for an undo, isn't here.
   */
  built: optional(
    list(
      object({
        ...{ id: word, image: word, tag: word, commit: word, at: word },
        /** See `SourceVersion`. */
        folder: optional(word),
      }),
    ),
  ),
  /** Images from folders that take the place of those that Git names. See `StandIns`. */
  standIns: optional(list(object({ image: word, to: word }))),
  /** Images from folders that the app didn't work with, newest first. Only a new build can follow one. */
  badImages: optional(list(word)),
  /** Code that no image could be made from, newest first. Not built again by itself for a day. */
  failedBuilds: optional(
    list(object({ image: word, commit: word, at: word, message: sentences })),
  ),
  /** The run of an automation in a container of the app that hasn't ended yet, as far as anybody knows. */
  run: optional(word),
  /** Since when each automation is there, by its id. Missing for those from before this was written down. */
  jobsSince: optional(list(object({ job: word, at: word }))),
  /** What the newest version of a repo was called when an automation last had a look at it. */
  seen: optional(list(object({ job: word, version: word }))),
  /** Every image that was downloaded for it and may still be there. */
  images: list(sentences, 1000),
  /** `bytes` is missing when it took too long. */
  data: optional(object({ measuredAt: word, bytes: optional(whole()) })),
});
export type AppState = ReturnType<typeof parseState>;

const nothing = (): AppState => ({ failed: [], history: [], images: [] });

/** What the machine remembers about each app, in a file of its own. */
export class AppStates {
  private readonly layout: Layout;

  constructor(layout: Layout) {
    this.layout = layout;
  }

  /** Every app that was ever deployed here. */
  names(): string[] {
    if (!existsSync(this.layout.states)) return [];
    return readdirSync(this.layout.states)
      .filter((file) => file.endsWith(".json"))
      .map((file) => file.slice(0, -".json".length))
      .filter(isName)
      .sort();
  }

  read(app: string): AppState {
    const { state: path } = this.layout.app(app);
    const state = readJson(path, parseState);
    // To take a damaged file for a missing one would mean to forget where its data belongs.
    if (!state && existsSync(path)) {
      throw new AppProblem(`The file ${path} is damaged.`);
    }
    return state ?? nothing();
  }

  /** Afterwards it's on the disk, even if the power fails. */
  update(app: string, change: Partial<AppState>): AppState {
    const { failed, history, images, ...rest } = {
      ...this.read(app),
      ...change,
    };
    const state = {
      ...rest,
      failed: failed.slice(0, keptFailures),
      history: newestOf(history, keptResults),
      images: [...new Set(images)].slice(-1000),
    };
    const json = JSON.stringify(state);
    // What can't be read again must not replace what can.
    parseState(JSON.parse(json));
    writeSafely(this.layout.app(app).state, json);
    return state;
  }
}
