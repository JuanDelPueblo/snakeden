import type { Server } from "bun";
import type { Database } from "bun:sqlite";
import { dirname, join } from "node:path";
import { backUpDaily, openDatabase } from "./core/database.ts";
import { startDen } from "./core/den.ts";
import type { TopicEvent } from "./core/drivers.ts";
import { Keys } from "./core/keys.ts";
import { logError } from "./core/log.ts";
import { loginSecret } from "./core/login-secret.ts";
import { Passkeys } from "./core/passkeys.ts";
import { type App, serveDen } from "./core/server.ts";
import { Sessions } from "./core/session.ts";
import type { Settings } from "./core/settings.ts";
import type { Systems } from "./drivers/index.ts";
import { activityApi } from "./features/activity/api.ts";
import { appsApi } from "./features/apps/api.ts";
import { updateByItself } from "./features/apps/automatic.ts";
import { saveRenewed } from "./features/apps/renewed.ts";
import { installApi } from "./features/apps/install/api.ts";
import { appSettings, settingsApi } from "./features/apps/settings-api.ts";
import { resumeChanges } from "./features/apps/update-app.ts";
import { automationsApi } from "./features/automations/api.ts";
import { editAutomationsApi } from "./features/automations/edit-api.ts";
import { commandLineApi } from "./features/command-line/api.ts";
import { connectionsApi } from "./features/connections/api.ts";
import { ConnectionHistory } from "./features/connections/history.ts";
import { commandPrograms } from "./features/command-line/programs.ts";
import { configApi } from "./features/config/api.ts";
import { homeDenApi } from "./features/home-den/api.ts";
import { whyClosedAtHome } from "./features/home-den/closed.ts";
import { homeUrlOf } from "./core/below-den.ts";
import { HomeSide, type HomeTiming } from "./features/home-den/home-side.ts";
import { keepHomeUpdated } from "./features/home-den/keep-up.ts";
import { MainSide, type MainTiming } from "./features/home-den/main-side.ts";
import { isOutsideThere } from "./features/home-den/outside.ts";
import {
  ownApp,
  type SetUpTiming,
  defaultTiming as setUpTiming,
} from "./features/home-den/set-up.ts";
import { machinesApi } from "./features/machines/api.ts";
import { notificationsApi } from "./features/notifications/api.ts";
import { Notifications } from "./features/notifications/notifications.ts";
import { profileApi } from "./features/profile/api.ts";
import { backupsApi } from "./features/backups/api.ts";
import { sharesApi } from "./features/storage/api.ts";
import { vmsApi } from "./features/vms/api.ts";

const hour = 60 * 60 * 1000;

/** Puts the parts of the den together and starts them. */
export function start(
  settings: Settings,
  connect: (
    database: Database,
    receive: (event: TopicEvent) => void,
    /** The config repo of the main den, once a home den knows it. */
    homeRepo: () => string | undefined,
  ) => Systems,
  app: App,
  /** Only tests and the demo change these. */
  {
    updates,
    home: homeTiming = {},
    isPushService,
    storage = { open: openDatabase, backUp: backUpDaily },
    whyClosed = settings.home && whyClosedAtHome(settings.home.mainUrl),
    // Next to the program, like the web app. `src` has only the script and no programs.
    programs = join(dirname(Bun.main), "agent"),
    webVersion,
  }: {
    updates?: Parameters<typeof updateByItself>[2];
    programs?: string;
    /** As `serveDen` takes it. */
    webVersion?: string;
    /** For both sides of a home den. */
    home?: {
      main?: Partial<MainTiming>;
      home?: Partial<HomeTiming>;
      setUp?: Partial<SetUpTiming>;
      keepUp?: Parameters<typeof keepHomeUpdated>[2];
      isOutsideThere?: () => Promise<boolean>;
      /** Where it is, in place of the name below that of the main den. */
      url?: string;
    };
    isPushService?: (endpoint: string) => boolean;
    /** Where the database is, by the folder of the data. */
    storage?: {
      open: (folder: string) => Database;
      backUp: (database: Database, folder: string) => void;
    };
    /** Says why this den doesn't do something, as `serveDen` asks. */
    whyClosed?: (method: string, path: string) => string | undefined;
  } = {},
): { server: Server<undefined>; stop: () => Promise<void> } {
  const database = storage.open(settings.dataFolder);
  const backUp = () => {
    try {
      storage.backUp(database, settings.dataFolder);
    } catch (error) {
      logError("Couldn't back up the database", error);
    }
  };
  backUp();
  const backupTimer = setInterval(backUp, hour);

  const stopping = new AbortController();
  const notifications = new Notifications({
    database,
    folder: settings.dataFolder,
    url: settings.url,
    isPushService,
  });
  const { signal } = stopping;
  const homeSide =
    settings.home &&
    new HomeSide({
      ...{ ...settings.home, folder: settings.dataFolder },
      isOutsideThere:
        homeTiming.isOutsideThere ??
        (() => isOutsideThere(notifications.push.endpoints())),
      timing: homeTiming.home,
    });
  const {
    messages,
    care,
    door,
    repo = settings.github?.repo,
    homeDen,
    describeImage,
    ...systems
  } = connect(
    database,
    (event) => notifications.receive(event),
    () => homeSide?.repo,
  );
  const history = new ConnectionHistory(database);
  const den = startDen(
    {
      ...{ ...systems, database },
      onEvents: (id, events) => history.happened(id, events),
    },
    signal,
  );
  // Everything that a den does by itself is for the main one. Otherwise it would be done twice.
  notifications.start(den, signal, { isWatching: !homeSide, messages });
  care.start(den, signal);
  history.start(den, signal);
  const secret = settings.home ? undefined : loginSecret(settings);
  const login = () => homeSide?.login() ?? secret;
  const keys = new Keys(database, login);
  // They belong to the main den, and also work at the home den below it.
  const passkeys = new Passkeys(database, {
    url: settings.url,
    rpId: new URL(settings.home?.mainUrl ?? settings.url).hostname,
  });
  const main =
    homeSide || settings.sample
      ? undefined
      : new MainSide({
          ...{ database, care, den, timing: homeTiming.main },
          login: secret!,
          lockOut: () => notifications.renewKeys(),
          read: () => ({
            push: notifications.export(),
            keys: keys.export(),
            passkeys: passkeys.export(),
            repo,
            name: den.state.read().profile.name,
            home: den.state.read().profile.home,
          }),
        });
  main?.start(signal);
  resumeChanges(den);
  den.operations.interruptRest();
  const homeOptions = main && {
    ...{ den, care, main, repo, url: settings.url },
    homeUrl: homeTiming.url ?? homeUrlOf(settings.url),
    timing: { ...setUpTiming, ...homeTiming.setUp },
  };
  if (!homeSide) updateByItself(den, signal, updates);
  if (!homeSide) saveRenewed(den, signal, updates);
  if (homeOptions) keepHomeUpdated(homeOptions, signal, homeTiming.keepUp);
  const features = [
    appsApi,
    settingsApi,
    installApi(describeImage),
    vmsApi({ origin: settings.url.origin }),
    sharesApi,
    backupsApi,
    automationsApi,
    editAutomationsApi(describeImage),
    configApi,
    activityApi,
    profileApi(database),
    machinesApi(care),
    commandLineApi(keys, settings.url),
    connectionsApi({
      history,
      findOwnApp: () => ownApp({ den, care }),
      secrets: appSettings(den),
    }),
  ];
  const sessions = new Sessions(
    settings.url,
    login,
    () =>
      homeSide || main?.trusted
        ? new URL(settings.home?.mainUrl ?? settings.url).hostname
        : undefined,
    (id) => passkeys.has(id),
  );
  passkeys.whenRemoved = (id) => sessions.endPasskey(id);
  const server = serveDen(
    den,
    settings,
    [
      ...features.map((api) => api(den)),
      notificationsApi(notifications),
      homeOptions ? homeDenApi(homeOptions) : {},
      homeDen?.(den, settings.url) ?? {},
    ],
    { ...app, ...commandPrograms(programs, settings.url) },
    door,
    {
      ...{ keys, passkeys, sessions, whyClosed, webVersion },
    },
  );
  homeSide?.start(
    {
      ...{ care, keys, passkeys, notifications, den },
      endSessions: () => sessions.endAll(),
    },
    signal,
  );

  return {
    server,
    async stop() {
      stopping.abort();
      clearInterval(backupTimer);
      // Event streams never end by themselves, so this closes them.
      await server.stop(true);
      database.close();
    },
  };
}
