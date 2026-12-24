import { imagesIn, putImages } from "../../config/compose-images.ts";
import { readImage } from "../../config/image.ts";
import type { Den } from "../../core/den.ts";
import { Problem, type UpdatesDriver } from "../../core/drivers.ts";
import { logError } from "../../core/log.ts";
import type { UnsavedVersion } from "../../core/state.ts";
import type { Alert, App } from "../../core/types.ts";

const defaultTiming = {
  lookMs: 10_000,
  /** How long to wait until the same is tried again. */
  againMs: 10 * 60_000,
};

/** GitHub can be away for a while, and nobody has to do anything about that. */
const triesBeforeAlert = 3;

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
  const tries = new Map<string, { notBefore: number; failed: number }>();
  let unsaved = new Map<string, UnsavedVersion>();
  let isSaving = false;

  async function save(
    updates: UpdatesDriver,
    { app, driver, file, images }: Renewed,
  ): Promise<void> {
    const versions = images.map(({ image }) => readImage(image).tag);
    await updates.changeFiles(
      [{ file, change: (text) => withImages(text, images) }],
      `Use the image of ${app.name} that was built again: ${[...new Set(versions)].join(", ")}`.replace(
        /\s+/g,
        " ",
      ),
    );
    // The machine sees it at once, and not only at its next look.
    await driver.checkFiles(app.id).catch((error: unknown) => {
      logError(`Couldn't ask for the files of ${app.id}`, error);
    });
  }

  async function look(): Promise<void> {
    const updates = state.updatesDriver();
    if (!updates) return;
    const next = new Map<string, UnsavedVersion>();
    for (const one of state.renewedImages()) {
      const { app, images } = one;
      const key = `${app.id} ${JSON.stringify(images)}`;
      const { notBefore, failed } = tries.get(key) ?? {
        ...{ notBefore: 0, failed: 0 },
      };
      const known = unsaved.get(app.id);
      if (performance.now() < notBefore) {
        if (known) next.set(app.id, known);
        continue;
      }
      const again = performance.now() + againMs;
      try {
        await save(updates, one);
        tries.set(key, { notBefore: again, failed: 0 });
      } catch (error) {
        logError(`Couldn't write the images of ${app.id} into Git`, error);
        tries.set(key, { notBefore: again, failed: failed + 1 });
        next.set(app.id, {
          problem: whyUnsaved(one, error),
          ...(failed + 1 >= triesBeforeAlert && {
            alert: known?.alert ?? alertFor(app),
          }),
        });
      }
    }
    if (Bun.deepEquals(next, unsaved)) return;
    unsaved = next;
    state.setUnsaved(next);
  }

  const timer = setInterval(() => {
    if (isSaving) return;
    isSaving = true;
    void look()
      .catch((error) => logError("Couldn't save versions in Git", error))
      .finally(() => (isSaving = false));
  }, lookMs);
  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}

type Renewed = ReturnType<Den["state"]["renewedImages"]>[number];

function whyUnsaved({ images }: Renewed, error: unknown): string {
  const [first] = images;
  const reason =
    error instanceof Problem
      ? error.message
      : "The log of SnakeDen has the details.";
  return `Git still names ${first!.before}, and ${first!.image} runs. ${reason}`;
}

const alertFor = ({ id, machineId, name }: App): Alert => ({
  ...{ id: `unsaved/${id}`, appId: id, machineId, source: "github" },
  level: "warning",
  title: `The version of ${name} can't be saved in Git`,
  since: new Date().toISOString(),
});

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
