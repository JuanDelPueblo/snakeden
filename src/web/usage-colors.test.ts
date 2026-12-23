import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Colour = [red: number, green: number, blue: number];

const css = readFileSync(join(import.meta.dir, "styles.css"), "utf8");
const names = ["apps", "vms", "files", "snapshots", "system"];
const themes = {
  light: css.slice(0, css.indexOf(".dark {")),
  dark: css.slice(css.indexOf(".dark {")),
};
/** The empty bar on a card, which is a tenth of the colour of the text. */
const tracks = { light: "#e8e8e8", dark: "#2a2e2c" };

const linear = (value: number) =>
  value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
const read = (hex: string) =>
  [1, 3, 5].map((at) =>
    linear(Number.parseInt(hex.slice(at, at + 2), 16) / 255),
  ) as Colour;
const times = (rows: number[][], colour: number[]) =>
  rows.map((row) => row.reduce((sum, one, i) => sum + one * colour[i]!, 0));

/** WCAG 2.2 */
function contrast(a: Colour, b: Colour): number {
  const [light, dark] = [a, b]
    .map((one) => times([[0.2126, 0.7152, 0.0722]], one)[0]! + 0.05)
    .toSorted((one, other) => other - one);
  return light! / dark!;
}

/** How somebody sees it who has none of one kind of cone. Machado, Oliveira and Fernandes (2009) */
const kinds = {
  everybody: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  protanopia: [
    [0.152286, 1.052583, -0.204868],
    [0.114503, 0.786281, 0.099216],
    [-0.003882, -0.048116, 1.051998],
  ],
  deuteranopia: [
    [0.367322, 0.860646, -0.227968],
    [0.280085, 0.672501, 0.047413],
    [-0.01182, 0.04294, 0.968881],
  ],
  tritanopia: [
    [1.255528, -0.076749, -0.178779],
    [-0.078411, 0.930809, 0.147602],
    [0.004733, 0.691367, 0.3039],
  ],
};

/** https://bottosson.github.io/posts/oklab/ */
function oklab(colour: number[]): number[] {
  const cones = times(
    [
      [0.4122214708, 0.5363325363, 0.0514459929],
      [0.2119034982, 0.6806995451, 0.1073969566],
      [0.0883024619, 0.2817188376, 0.6299787005],
    ],
    colour.map((one) => Math.min(1, Math.max(0, one))),
  );
  return times(
    [
      [0.2104542553, 0.793617785, -0.0040720468],
      [1.9779984951, -2.428592205, 0.4505937099],
      [0.0259040371, 0.7827717662, -0.808675766],
    ],
    cones.map(Math.cbrt),
  );
}

test.each(["light", "dark"] as const)(
  "the parts of a bar can be told apart in the %s theme",
  (theme) => {
    const colours = names.map((name) => {
      const hex = new RegExp(`--part-${name}: (#[0-9a-f]{6});`).exec(
        themes[theme],
      )![1]!;
      return { name, colour: read(hex) };
    });
    for (const { name, colour } of colours) {
      expect(
        contrast(colour, read(tracks[theme])),
        `${name} on the empty bar`,
      ).toBeGreaterThan(3);
    }
    // Any two can be next to each other, because the ones between them can be missing.
    for (const [kind, rows] of Object.entries(kinds)) {
      for (const [i, one] of colours.entries()) {
        for (const other of colours.slice(i + 1)) {
          const [a, b] = [one, other].map(({ colour }) =>
            oklab(times(rows, colour)),
          );
          expect(
            100 * Math.hypot(...a!.map((value, at) => value - b![at]!)),
            `${one.name} and ${other.name} with ${kind}`,
          ).toBeGreaterThan(kind === "tritanopia" ? 8 : 11);
        }
      }
    }
  },
);
