import type { Database } from "bun:sqlite";
import { lookup } from "node:dns/promises";
import type { Den } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import { tokenHash } from "../../core/home-key.ts";
import { type Api, eventStream } from "../../core/http.ts";
import type { MachineCare } from "../../core/machine-care.ts";
import {
  aliveMs,
  alivePath,
  type SavedHome,
  type SharedWithHome,
  sharedPath,
} from "./shared.ts";

const savedKey = "home-den";
const findMs = 60_000;
const defaultTiming = {
  /** How often to look whether something that the home den needs has changed. */
  lookMs: 1000,
  /** A home den that has said nothing for longer isn't there. */
  silentMs: aliveMs * 3,
};
export type MainTiming = typeof defaultTiming;

/** The main den's side of its home den: who it is, and what it gets. */
export class MainSide {
  private saved: SavedHome | undefined;
  private heardAt: number | undefined;
  private readonly timing: MainTiming;
  private readonly listeners = new Set<(json: string) => void>();
  private last = "";
  private isFound: boolean | undefined;

  constructor(
    private readonly options: {
      database: Database;
      care: MachineCare;
      den: Den;
      /** Everything but the machines, which depend on the home den. */
      read: () => Omit<SharedWithHome, "machines" | "mainMachine">;
      timing?: Partial<MainTiming>;
    },
  ) {
    this.timing = { ...defaultTiming, ...options.timing };
    const row = options.database
      .query<{ value: string }, [string]>(
        "SELECT value FROM preferences WHERE key = ?",
      )
      .get(savedKey);
    this.saved = row ? (JSON.parse(row.value) as SavedHome) : undefined;
  }

  start(signal: AbortSignal): void {
    this.introduce();
    this.show();
    const timer = setInterval(() => {
      this.show();
      if (this.listeners.size === 0) return;
      const json = this.shared();
      if (json === undefined || json === this.last) return;
      this.last = json;
      for (const listener of this.listeners) listener(json);
    }, this.timing.lookMs);
    const names = setInterval(() => void this.find(), findMs);
    void this.find();
    signal.addEventListener(
      "abort",
      () => {
        clearInterval(timer);
        clearInterval(names);
      },
      { once: true },
    );
  }

  /** Whether the name of the home den leads anywhere. This den itself has no use for it. */
  private async find(): Promise<void> {
    const { saved } = this;
    if (!saved) return;
    const isFound = await lookup(new URL(saved.url).hostname).then(
      () => true,
      () => false,
    );
    if (saved === this.saved) this.isFound = isFound;
  }

  get(): SavedHome | undefined {
    return this.saved;
  }

  require(): SavedHome {
    if (this.saved) return this.saved;
    throw new Problem("There is no home den anymore.", 404);
  }

  get isConnected(): boolean {
    return (
      this.heardAt !== undefined &&
      Date.now() - this.heardAt < this.timing.silentMs
    );
  }

  /** Undefined forgets it. From then on, neither this den nor a machine trusts it. */
  save(saved: SavedHome | undefined): void {
    const { database } = this.options;
    const isOther = saved?.tokenHash !== this.saved?.tokenHash;
    if (saved) {
      database
        .query(
          "INSERT INTO preferences VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value",
        )
        .run(savedKey, JSON.stringify(saved));
    } else {
      database.query("DELETE FROM preferences WHERE key = ?").run(savedKey);
    }
    this.saved = saved;
    this.isFound = undefined;
    void this.find();
    if (isOther) {
      this.heardAt = undefined;
      for (const end of [...this.ends]) end();
    }
    this.introduce();
    this.show();
  }

  private readonly ends = new Set<() => void>();

  private introduce(): void {
    const { care } = this.options;
    const { saved } = this;
    care.trustHome(
      saved && { url: saved.url, denKey: saved.publicKey },
      (id) => saved !== undefined && !saved.without.includes(id),
    );
  }

  private show(): void {
    const { saved, heardAt } = this;
    const { state } = this.options.den;
    const { machines } = state.read();
    const ownMachine = this.options.care.ownMachine();
    state.setDens({
      role: "main",
      ...(ownMachine !== undefined && { ownMachine }),
      ...(saved && {
        home: {
          ...{ url: saved.url, appId: saved.appId, machineId: saved.machineId },
          connected: this.isConnected,
          ...(this.isFound !== undefined && { isFound: this.isFound }),
          // Each sign of life would be a change for every browser.
          ...(heardAt !== undefined &&
            !this.isConnected && {
              answeredAt: new Date(heardAt).toISOString(),
            }),
          machines: machines
            .map(({ id }) => id)
            .filter((id) => !saved.without.includes(id)),
        },
      }),
    });
  }

  private shared(): string | undefined {
    const { saved } = this;
    if (!saved) return undefined;
    const { care, den, read } = this.options;
    const own = care.ownMachine();
    const machine = den.state.read().machines.find(({ id }) => id === own);
    return JSON.stringify({
      ...read(),
      machines: care.trusted().filter(({ id }) => !saved.without.includes(id)),
      ...(machine && { mainMachine: machine.name }),
    } satisfies SharedWithHome);
  }

  /** Throws unless the request comes from the home den. */
  private requireHome(request: Request): void {
    const [, token = ""] =
      /^Bearer (home_[\w-]{43})$/.exec(
        request.headers.get("authorization") ?? "",
      ) ?? [];
    // The hash is no secret, so how long this takes tells nothing.
    if (this.saved && tokenHash(token) === this.saved.tokenHash) return;
    throw new Problem("The main den doesn't know this home den.", 401);
  }

  /** What the home den asks for. */
  api(): Api {
    return {
      [sharedPath as "/api/home-den/shared"]: {
        GET: (request) => {
          this.requireHome(request);
          this.heardAt = Date.now();
          return eventStream(request, (send, close) => {
            const listener = (json: string) => send("shared", json);
            const json = this.shared();
            this.last = json ?? "";
            if (json) listener(json);
            this.listeners.add(listener);
            this.ends.add(close);
            return () => {
              this.listeners.delete(listener);
              this.ends.delete(close);
            };
          });
        },
      },
      [alivePath as "/api/home-den/alive"]: {
        POST: (request) => {
          this.requireHome(request);
          this.heardAt = Date.now();
          this.show();
          return new Response(null, { status: 204 });
        },
      },
    };
  }
}
