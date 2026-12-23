import { imagesIn, putImages } from "../../config/compose-images.ts";
import { readImage } from "../../config/image.ts";
import type { Den } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import { logError } from "../../core/log.ts";

const defaultTiming = {
  lookMs: 10_000,
  /** How long to wait until the same is tried again. */
  againMs: 10 * 60_000,
};

/**
 * Writes the images into Git that machines have built because the ones that Git names are gone. Nobody has
 * to agree to that: they run already, and nobody can bring the others back.
 */
export function saveRenewed(
  { state }: Pick<Den, "state">,
  signal: AbortSignal,
  timing: Partial<typeof defaultTiming> = {},
): void {
  const { lookMs, againMs } = { ...defaultTiming, ...timing };
  /** By app and images. */
  const notBefore = new Map<string, number>();
  let isSaving = false;

  async function look(): Promise<void> {
    const updates = state.updatesDriver();
    if (!updates) return;
    for (const { app, driver, file, images } of state.renewedImages()) {
      const key = `${app.id} ${JSON.stringify(images)}`;
      if (performance.now() < (notBefore.get(key) ?? 0)) continue;
      notBefore.set(key, performance.now() + againMs);
      try {
        const versions = images.map(({ image }) => readImage(image).tag);
        await updates.changeFiles(
          [{ file, change: (text) => withImages(text, images) }],
          `Use the image of ${app.name} that was built again: ${[...new Set(versions)].join(", ")}`.replace(
            /\s+/g,
            " ",
          ),
        );
        // The machine sees it at once, and not only at its next look.
        await driver.checkFiles(app.id);
      } catch (error) {
        logError(`Couldn't write the images of ${app.id} into Git`, error);
      }
    }
  }

  const timer = setInterval(() => {
    if (isSaving) return;
    isSaving = true;
    void look().finally(() => (isSaving = false));
  }, lookMs);
  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}

type Change = { service: string; before: string; image: string };

/** Somebody may have written another version there meanwhile, and that one counts. */
function withImages(text: string, images: Change[]): string {
  const now = imagesIn(text);
  const left = images.filter(({ service, before }) => now[service] === before);
  const next = putImages(text, left);
  if (next !== undefined) return next;
  throw new Problem(
    `SnakeDen can't change the version in compose.yaml. Write ${left.map(({ image }) => image).join(" and ")} there yourself.`,
    409,
  );
}
