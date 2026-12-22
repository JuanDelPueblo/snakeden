// Draws every app icon from src/web/icons/mark.svg. Run it with `bun scripts/make-icons.ts` after a
// change to the mark, and commit the result.
import { chromium } from "@playwright/test";

const mark = await Bun.file("src/web/icons/mark.svg").text();
const night = "#10271b";

const icons = [
  // `size` is the share of the width that the mark takes. Android may cut a maskable icon down to
  // a circle that is 80% as wide.
  { name: "icon-192", pixels: 192, size: 0.66, radius: 0.22 },
  { name: "icon-512", pixels: 512, size: 0.66, radius: 0.22 },
  { name: "maskable-512", pixels: 512, size: 0.5, radius: 0 },
  // Android shows a notification's small icon in one colour.
  { name: "badge-96", pixels: 96, size: 0.92, radius: 0, plain: true },
];

const browser = await chromium.launch();
for (const { name, pixels, size, radius, plain } of icons) {
  const page = await browser.newPage({
    viewport: { width: pixels, height: pixels },
  });
  await page.setContent(`
    <style>
      body { margin: 0; height: 100vh; display: grid; place-items: center;
        ${plain ? "" : `background: ${night}; border-radius: ${radius * 100}%;`} }
      svg { width: ${size * 100}vw; ${plain ? "color: white;" : ""} }
    </style>${mark}`);
  await page.screenshot({
    path: `src/web/public/icons/${name}.png`,
    omitBackground: true,
  });
  await page.close();
}
await browser.close();

const markOnTile = mark
  .replace(/viewBox="[^"]*"/, 'viewBox="-1.8 -1.6 33.6 33.6"')
  .replace(
    ">",
    `>\n  <rect x="-1.8" y="-1.6" width="33.6" height="33.6" rx="7.4" fill="${night}" />`,
  );
await Bun.write("src/web/public/icons/icon.svg", markOnTile);
