import { afterEach, expect, spyOn, test } from "bun:test";
import type { Den } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import { saveRenewed } from "./renewed.ts";

const image = "local/tool:20261224.1";
const compose = (image: string) =>
  `services:\n  tool:\n    image: ${image} # Built here\n  cache:\n    image: redis:8.0\n`;

let stop = new AbortController();
afterEach(() => stop.abort());

/** A den whose machine runs another image than Git names. */
function start(text: string) {
  stop = new AbortController();
  const found = { text, saved: 0, checked: 0, problem: undefined as unknown };
  const images = [{ service: "tool", before: "local/tool:0", image }];
  const state = {
    renewedImages: () => [
      {
        app: { id: "home/tool", name: "Tool" },
        driver: { checkFiles: async () => void found.checked++ },
        ...{ file: "file", images },
      },
    ],
    updatesDriver: () => ({
      async changeFiles(
        [{ change }]: [{ change: (text: string) => string }],
        message: string,
      ) {
        expect(message).toBe(
          "Use the image of Tool that was built again: 20261224.1",
        );
        found.saved++;
        try {
          found.text = change(found.text);
        } catch (error) {
          found.problem = error;
          throw error;
        }
      },
    }),
  };
  const den = { state } as unknown as Den;
  saveRenewed(den, stop.signal, { lookMs: 5, againMs: 60_000 });
  return found;
}

test("a new image that runs is written into Git once, and then the machine looks again", async () => {
  const found = start(compose("local/tool:0"));
  while (found.checked === 0) await Bun.sleep(5);
  expect(found.text).toBe(compose(image));
  // The machine still says so until it has looked.
  await Bun.sleep(50);
  expect(found.saved).toBe(1);
});

test("a version that somebody has written there meanwhile stays", async () => {
  const found = start(compose("local/tool:20261225.1"));
  while (found.checked === 0) await Bun.sleep(5);
  expect(found.text).toBe(compose("local/tool:20261225.1"));
});

test("a file that nobody can change safely isn't tried again and again", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const text = 'services:\n  tool: { image: "local\\/tool:0" }\n';
  const found = start(text);
  while (!found.problem) await Bun.sleep(5);
  expect(found.problem).toBeInstanceOf(Problem);
  await Bun.sleep(50);
  expect(found.saved).toBe(1);
  expect(found.text).toBe(text);
  log.mockRestore();
});
