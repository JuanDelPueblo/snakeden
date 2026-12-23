/**
 * Builds the command line for a computer that can't be a machine of SnakeDen, into `dist/command`. The
 * den itself only hands out the program for Linux, because each one takes about 80 MB.
 *
 * bun scripts/build-command.ts <mac-arm64|mac-x64|windows-x64|windows-arm64>
 */
import { join } from "node:path";

const targets = {
  "mac-arm64": "bun-darwin-arm64",
  "mac-x64": "bun-darwin-x64",
  "windows-x64": "bun-windows-x64-baseline",
  "windows-arm64": "bun-windows-arm64",
} as const;

const given = process.argv[2] ?? "";
if (!Object.hasOwn(targets, given)) {
  console.error(`Name one of these: ${Object.keys(targets).join(", ")}.`);
  process.exit(2);
}
const root = join(import.meta.dir, "..");
const outfile = join(root, `dist/command/snakeden-${given}`);
await Bun.build({
  entrypoints: [join(root, "src/command/main.ts")],
  compile: {
    target: targets[given as keyof typeof targets],
    outfile,
    execArgv: ["--use-system-ca"],
    // It runs in any folder, so it must not read settings from there.
    autoloadDotenv: false,
    autoloadBunfig: false,
  },
});
console.log(`Built ${outfile}${given.startsWith("windows") ? ".exe" : ""}`);
