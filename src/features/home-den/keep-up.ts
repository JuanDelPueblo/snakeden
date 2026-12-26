import { Problem } from "../../core/drivers.ts";
import { logError } from "../../core/log.ts";
import { denImageOf } from "../../core/den-image.ts";
import { ownApp, type SetUpOptions, updateHome } from "./set-up.ts";

const minute = 60_000;
const defaultTiming = {
  lookMs: 30_000,
  /** How long the main den has to work with a version before the home den gets it. */
  provenMs: 5 * minute,
  /** How long to wait after a failure. */
  againMs: 60 * minute,
};
const mostTries = 3;

/** The home den gets each version of the main den, and only once that works. */
export function keepHomeUpdated(
  options: SetUpOptions,
  signal: AbortSignal,
  given: Partial<typeof defaultTiming> = {},
): void {
  const timing = { ...defaultTiming, ...given };
  const { den, main } = options;
  const startedAt = performance.now();
  /** By image. After a restart of the den, each gets its tries again. */
  const tries = new Map<string, { count: number; notBefore: number }>();

  function look(): void {
    const saved = main.get();
    if (!saved) return;
    if (performance.now() - startedAt < timing.provenMs) return;
    const own = ownApp(options);
    const home = den.state.read().apps.find(({ id }) => id === saved.appId);
    const image = denImageOf(own);
    if (!home || !image || own?.isBusy || home.isBusy) return;
    // Also when it doesn't connect or isn't well, because the next version may be what repairs it. One that
    // somebody has stopped stays that way.
    if (["stopped", "unknown"].includes(home.state)) return;
    if (denImageOf(home) === image) return;
    // While Git has another version for the main den than the one that runs, it's being updated.
    if (own?.state !== "running") return;
    const { count, notBefore } = tries.get(image) ?? { count: 0, notBefore: 0 };
    if (count >= mostTries || performance.now() < notBefore) return;
    tries.set(image, {
      count: count + 1,
      notBefore: performance.now() + timing.againMs,
    });
    den.operations.start(
      {
        ...{ title: `Update ${home.name}`, action: "update" },
        target: { kind: "app", id: home.id, name: home.name },
        ...{ timeoutMs: 60 * minute, automatic: true },
      },
      (progress) => updateHome(options, home, image, progress),
    );
  }

  const timer = setInterval(() => {
    try {
      look();
    } catch (error) {
      if (!(error instanceof Problem)) {
        logError("Couldn't look after the version of the home den", error);
      }
    }
  }, timing.lookMs);
  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}
