import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Den } from "../../core/den.ts";
import { type HomeKey, tokenOf } from "../../core/home-key.ts";
import type { Keys } from "../../core/keys.ts";
import { hideInLog, logError } from "../../core/log.ts";
import type { LoginSecret } from "../../core/login-secret.ts";
import type { MachineCare } from "../../core/machine-care.ts";
import type { Passkeys } from "../../core/passkeys.ts";
import type { Notifications } from "../notifications/notifications.ts";
import { homeKey } from "../notifications/watcher.ts";
import {
  aliveMs,
  alivePath,
  type SharedWithHome,
  sharedPath,
  unknownHome,
} from "./shared.ts";

const second = 1000;
const defaultTiming = {
  aliveMs,
  /** The main den says something every 20 seconds. */
  silenceMs: 45 * second,
  firstWaitMs: second,
  longestWaitMs: 15 * second,
  /** An update of the main den or a restart of its machine is over by then. */
  outageMs: 4 * 60 * second,
  /** The main den has to answer for this long before it counts as back. */
  steadyMs: 30 * second,
  lookMs: 5 * second,
};
export type HomeTiming = typeof defaultTiming;

const fileName = "shared.json";
/**
 * The home den's side: it follows the main den, keeps what that shares on its own disk, and says so when
 * the main den is gone.
 */
export class HomeSide {
  private shared: SharedWithHome | undefined;
  private readonly timing: HomeTiming;
  private answeredAt: number | undefined;
  /** Since when it answers, or doesn't. */
  private since = Date.now();
  private isAnswering = false;
  private apply = (_: SharedWithHome) => {};

  constructor(
    private readonly options: {
      folder: string;
      /** Without a path. */
      mainUrl: string;
      key: HomeKey;
      /** Whether anything outside of the home answers. */
      isOutsideThere: () => Promise<boolean>;
      timing?: Partial<HomeTiming>;
    },
  ) {
    this.timing = { ...defaultTiming, ...options.timing };
    this.shared = this.readFile();
    if (this.shared) hideShared(this.shared);
  }

  login(): LoginSecret | undefined {
    return this.shared?.login;
  }
  get repo(): string | undefined {
    return this.shared?.repo;
  }

  start(
    {
      care,
      keys,
      passkeys,
      notifications,
      den,
      endSessions,
    }: {
      care: MachineCare;
      keys: Keys;
      passkeys: Passkeys;
      notifications: Notifications;
      den: Den;
      /** Ends every stream that was opened with a login. */
      endSessions: () => void;
    },
    signal: AbortSignal,
  ): void {
    this.apply = (shared) => {
      // One part that doesn't work must not keep the others away.
      const parts: [string, () => void][] = [
        ["machines", () => care.follow(shared.machines)],
        ["keys for the command line", () => keys.replace(shared.keys)],
        ["passkeys", () => passkeys.replace(shared.passkeys ?? [])],
        ["devices", () => notifications.takeOver(shared.push)],
        [
          "profile",
          () =>
            den.state.setProfile({
              name: shared.name,
              ...(shared.home !== undefined && { home: shared.home }),
            }),
        ],
      ];
      for (const [what, take] of parts) {
        try {
          take();
        } catch (error) {
          logError(`Couldn't take over the ${what} of the main den`, error);
        }
      }
    };
    this.endSessions = endSessions;
    this.release = () => {
      care.follow([]);
      keys.replace([]);
      passkeys.replace([]);
      notifications.push.replace([]);
    };
    if (this.shared) this.apply(this.shared);
    const show = () =>
      den.state.setDens({
        role: "home",
        main: {
          url: this.options.mainUrl,
          answers: this.isAnswering,
          ...(this.answeredAt !== undefined &&
            !this.isAnswering && {
              answeredAt: new Date(this.answeredAt).toISOString(),
            }),
        },
      });
    show();
    this.setAnswering = (answers) => {
      const now = Date.now();
      if (answers) this.answeredAt = now;
      if (answers === this.isAnswering) return;
      this.isAnswering = answers;
      this.since = now;
      show();
    };
    void this.follow(signal);
    void this.sayAlive(signal);
    void this.watch(notifications, signal);
  }

  private setAnswering = (_: boolean) => {};
  private release = () => {};
  private endSessions = () => {};

  private get headers() {
    return {
      Authorization: `Bearer ${tokenOf(this.options.key)}`,
      Origin: this.options.mainUrl,
    };
  }

  private async follow(signal: AbortSignal): Promise<void> {
    const { firstWaitMs, longestWaitMs } = this.timing;
    let failures = 0;
    while (!signal.aborted) {
      try {
        await this.listen(signal, () => (failures = 0));
      } catch (error) {
        if (failures === 0 && !signal.aborted) {
          console.error(
            `The main den doesn't answer: ${(error as Error).message}`,
          );
        }
      }
      this.setAnswering(false);
      if (signal.aborted) return;
      await Bun.sleep(Math.min(longestWaitMs, firstWaitMs * 2 ** failures++));
    }
  }

  /** Until the line ends. */
  private async listen(signal: AbortSignal, heard: () => void) {
    const silence = new AbortController();
    let timer: Timer | undefined;
    const wait = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => silence.abort(new Error("It has gone silent.")),
        this.timing.silenceMs,
      );
    };
    try {
      wait();
      const response = await fetch(this.options.mainUrl + sharedPath, {
        headers: this.headers,
        // The key goes to no other address.
        redirect: "manual",
        signal: AbortSignal.any([signal, silence.signal]),
      });
      if (!response.ok) {
        const reply = Object(await response.json().catch(() => undefined));
        if (reply.problem === unknownHome) this.forget();
        throw new Error(reply.problem ?? `It answers with ${response.status}.`);
      }
      const decoder = new TextDecoder();
      let rest = "";
      for await (const part of response.body!) {
        wait();
        heard();
        this.setAnswering(true);
        const events = (rest + decoder.decode(part, { stream: true })).split(
          "\n\n",
        );
        rest = events.pop()!;
        for (const event of events) {
          const [, data] = /^event: shared\ndata: (.*)$/.exec(event) ?? [];
          if (data) this.receive(data);
        }
      }
      throw new Error("It has closed the connection.");
    } finally {
      clearTimeout(timer);
    }
  }

  private receive(json: string): void {
    const shared = JSON.parse(json) as SharedWithHome;
    hideShared(shared);
    const isOtherLogin = shared.login.sessions !== this.shared?.login.sessions;
    this.shared = shared;
    if (isOtherLogin) this.endSessions();
    const path = this.path;
    const draft = `${path}.tmp`;
    try {
      writeFileSync(draft, json, { mode: 0o600, flush: true });
      chmodSync(draft, 0o600);
      renameSync(draft, path);
    } catch (error) {
      logError("Couldn't save what the main den shares", error);
    }
    this.apply(shared);
  }

  /** After it was removed, nobody should get in here with a login that the main den may still use. */
  private forget(): void {
    if (!this.shared) return;
    this.shared = undefined;
    this.release();
    this.endSessions();
    try {
      rmSync(this.path, { force: true });
    } catch (error) {
      logError("Couldn't delete what the main den has shared", error);
    }
  }

  private get path(): string {
    return join(this.options.folder, fileName);
  }

  private readFile(): SharedWithHome | undefined {
    if (!existsSync(this.path)) return undefined;
    try {
      return JSON.parse(readFileSync(this.path, "utf8")) as SharedWithHome;
    } catch (error) {
      // The main den sends all of it again.
      logError("What the main den has shared is damaged", error);
      return undefined;
    }
  }

  /** The stream alone could look open to the main den long after this den is gone. */
  private async sayAlive(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      if (this.isAnswering) {
        await fetch(this.options.mainUrl + alivePath, {
          method: "POST",
          headers: this.headers,
          redirect: "manual",
          signal: AbortSignal.any([signal, AbortSignal.timeout(10 * second)]),
        }).catch(() => {});
      }
      await Bun.sleep(this.timing.aliveMs);
    }
  }

  private async isMainThere(): Promise<boolean> {
    return await fetch(`${this.options.mainUrl}/api/health`, {
      // The connection from before may be dead.
      ...{ keepalive: false, redirect: "manual" },
      signal: AbortSignal.timeout(10 * second),
    })
      .then(
        async (answer) => Object(await answer.json()).ok === true,
        () => false,
      )
      .catch(() => false);
  }

  /** Tells once that the main den is gone, and once that it's back. */
  private async watch(
    { inbox }: Notifications,
    signal: AbortSignal,
  ): Promise<void> {
    const { lookMs, outageMs, steadyMs } = this.timing;
    /** How many looks in a row have found everything else but not the main den. */
    let gone = 0;
    while (!signal.aborted) {
      await Bun.sleep(lookMs);
      if (signal.aborted) return;
      // The main den has answered that this isn't its home den, or has never been there.
      if (!this.shared) continue;
      try {
        const lasted = Date.now() - this.since;
        if (this.isAnswering) gone = 0;
        const open = inbox.openProblems().find(({ key }) => key === homeKey);
        if (!this.isAnswering && !open && lasted >= outageMs) {
          // Without a way out of the home, the main den is likely fine, and says so itself. When the way
          // out has just come back, only a question tells whether the main den was ever gone.
          const isGone =
            (await this.options.isOutsideThere()) &&
            !(await this.isMainThere());
          gone = isGone ? gone + 1 : 0;
          if (gone < 2 || this.isAnswering) continue;
          const name = this.shared?.mainMachine;
          inbox.save(
            {
              key: homeKey,
              source: "machines",
              level: "critical",
              title: name ? `${name} is down` : "The main den is down",
              text: "Its den and its apps can't be reached. The home den still works.",
              url: "/",
              at: this.since,
            },
            "loud",
          );
        } else if (this.isAnswering && open && lasted >= steadyMs) {
          inbox.resolve(homeKey, Date.now(), "loud", {
            title: open.title.replace(/ is down$/, " is back"),
            text: "The main den answers again.",
          });
        }
      } catch (error) {
        logError("Couldn't look after the main den", error);
      }
    }
  }
}

function hideShared({ login, push }: SharedWithHome): void {
  hideInLog(
    [login?.sessions, login?.password, push?.keys?.privateKey].filter(
      (one) => one !== undefined,
    ),
  );
}
