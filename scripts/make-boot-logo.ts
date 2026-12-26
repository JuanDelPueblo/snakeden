// Draws the logo on the boot console from src/web/icons/mark.svg. Run it with
// `bun scripts/make-boot-logo.ts` after a change to the mark, and commit the result.
import { chromium } from "@playwright/test";

const mark = await Bun.file("src/web/icons/mark.svg").text();
const target = "image/root/usr/share/snakeden";

const browser = await chromium.launch();
const page = await browser.newPage();

/** The alpha of the mark, cropped to the shape and scaled to the given size. */
const alpha = (width: number, height: number) =>
  page.evaluate(
    async ({ mark, width, height }) => {
      const image = new Image();
      image.src = `data:image/svg+xml;base64,${btoa(mark)}`;
      await image.decode();
      const source = document.createElement("canvas");
      source.width = 256;
      source.height = 256;
      const sourceContext = source.getContext("2d");
      if (!sourceContext) throw new Error("There is no canvas context");
      sourceContext.drawImage(image, 0, 0, source.width, source.height);

      const pixels = sourceContext.getImageData(
        0,
        0,
        source.width,
        source.height,
      ).data;
      let left = source.width;
      let top = source.height;
      let right = 0;
      let bottom = 0;
      for (let y = 0; y < source.height; y++) {
        for (let x = 0; x < source.width; x++) {
          if ((pixels[(y * source.width + x) * 4 + 3] ?? 0) < 8) continue;
          left = Math.min(left, x);
          top = Math.min(top, y);
          right = Math.max(right, x + 1);
          bottom = Math.max(bottom, y + 1);
        }
      }

      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("There is no canvas context");
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = "high";
      context.drawImage(
        source,
        left,
        top,
        right - left,
        bottom - top,
        0,
        0,
        width,
        height,
      );
      const scaled = context.getImageData(0, 0, width, height).data;
      const result: number[] = [];
      for (let index = 3; index < scaled.length; index += 4) {
        result.push(scaled[index] ?? 0);
      }
      return result;
    },
    { mark, width, height },
  );

// Each half block is two square pixels: the shape keeps its proportions on a
// terminal, where a character is about twice as tall as it is wide.
const half = await alpha(32, 32);
const blocks: string[] = [];
for (let y = 0; y < 16; y++) {
  let line = "";
  for (let x = 0; x < 32; x++) {
    const above = (half[y * 64 + x] ?? 0) >= 110;
    const below = (half[(y * 2 + 1) * 32 + x] ?? 0) >= 110;
    line += above && below ? "█" : above ? "▀" : below ? "▄" : " ";
  }
  blocks.push(line.trimEnd());
}

// Serial and plain terminals get only ASCII, with the same shape and size.
const plain = await alpha(32, 16);
const ascii: string[] = [];
for (let y = 0; y < 16; y++) {
  let line = "";
  for (let x = 0; x < 32; x++) {
    line += (plain[y * 32 + x] ?? 0) >= 70 ? "#" : " ";
  }
  ascii.push(line.trimEnd());
}

await browser.close();
await Bun.write(`${target}/boot-logo.txt`, `${blocks.join("\n")}\n`);
await Bun.write(`${target}/boot-logo-ascii.txt`, `${ascii.join("\n")}\n`);
