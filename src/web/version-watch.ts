/** Finds the service worker of the version that the den serves, when that isn't the one of this page. */

/** A den that has just started may not hand out its new files at the first try. */
const lookAgainMs = [0, 3000, 10_000, 30_000];

type Registration = Pick<
  ServiceWorkerRegistration,
  "update" | "waiting" | "installing"
>;

/**
 * Returns what hears the version of the den, each time that a stream opens. It looks a few times and
 * then leaves it until the next stream. It never reloads the page.
 */
export function versionWatch(
  /** Of this page. While developing, it has none. */
  own: string | undefined,
  /** Nothing where the browser keeps no app. */
  registered: Promise<Registration | undefined>,
  {
    askWaiting,
    offerReload,
  }: {
    /** Lets a service worker that waits offer itself. */
    askWaiting: (worker: ServiceWorker) => void;
    offerReload: () => void;
  },
): (served: string) => Promise<void> {
  /** The version that was looked for last, so that a stream that opens again starts nothing twice. */
  let sought: string | undefined;

  return async (served) => {
    if (!own || served === sought) return;
    if (served === own) {
      sought = undefined;
      return;
    }
    sought = served;
    const registration = await registered;
    if (!registration) return offerReload();
    for (const wait of lookAgainMs) {
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (sought !== served) return;
      if (wait > 0 && registration.waiting) break;
      await registration.update().catch(() => {});
    }
    // It may have waited since before, with its offer closed. One that installs now offers by itself.
    if (registration.waiting) askWaiting(registration.waiting);
    else if (!registration.installing) sought = undefined;
  };
}
