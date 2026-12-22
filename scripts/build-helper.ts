/**
 * Builds the program that runs on machines, for each processor, into `dist/helper`. With the private
 * release key in HELPER_RELEASE_KEY, it also signs them, so that machines can update by themselves.
 *
 * bun scripts/build-helper.ts [--only x64]
 * bun scripts/build-helper.ts new-key
 */
import { copyFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import {
  type Architecture,
  architectures,
  helperVersion,
  type Release,
} from "../src/helper/protocol.ts";
import { releaseKey } from "../src/helper/release-key.ts";
import {
  isKeyPair,
  type KeyPair,
  newKeyPair,
  releaseText,
  signText,
} from "../src/helper/seal.ts";

const root = join(import.meta.dir, "..");
const output = join(root, "dist/helper");

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { only: { type: "string" } },
});

if (positionals[0] === "new-key") await makeKey();
else if (positionals.length > 0) fail(`There is no command ${positionals[0]}.`);
else await build(values.only);

async function makeKey(): Promise<void> {
  if (releaseKey) {
    fail(
      "There is a release key already. Machines trust only that one. To replace it anyway, first set it to undefined in src/helper/release-key.ts.",
    );
  }
  const { publicKey, privateKey } = newKeyPair();
  const path = join(root, "src/helper/release-key.ts");
  const source = await Bun.file(path).text();
  const changed = source.replace("= undefined;", `=\n  "${publicKey}";`);
  if (changed === source)
    fail(`Couldn't find the place for the key in ${path}.`);
  await Bun.write(path, changed);
  console.log(privateKey);
  console.error(
    "This is the private key. Put it into the GitHub secret HELPER_RELEASE_KEY and into a safe place, and commit src/helper/release-key.ts.",
  );
}

async function build(only: string | undefined): Promise<void> {
  const wanted = architectures.filter((one) => !only || one === only);
  if (wanted.length === 0) {
    fail(`--only takes one of ${architectures.join(", ")}.`);
  }
  const signer = readSigner();
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });

  const programs: Partial<
    Record<Architecture, { release: Release; signature?: string }>
  > = {};
  for (const architecture of wanted) {
    const program = await compile(architecture);
    const release: Release = {
      version: helperVersion,
      architecture,
      sha256: new Bun.CryptoHasher("sha256").update(program).digest("hex"),
    };
    programs[architecture] = {
      release,
      ...(signer && {
        signature: signText(
          signer.privateKey,
          signer.publicKey,
          releaseText(release),
        ),
      }),
    };
    // Node's gzip writes no time and no name, so the same program gives the same file.
    const packed = gzipSync(program, { level: 9 });
    await Bun.write(join(output, `snakeden-helper-${architecture}.gz`), packed);
    const megabytes = (packed.length / 1e6).toFixed(0);
    console.log(
      `Built the helper for ${architecture}, version ${helperVersion}, ${megabytes} MB, ${signer ? "signed" : "not signed"}`,
    );
  }
  await copyFile(
    join(root, "src/helper/install.sh"),
    join(output, "install.sh"),
  );
  await Bun.write(
    join(output, "releases.json"),
    `${JSON.stringify({ version: helperVersion, programs }, null, 2)}\n`,
  );
}

async function compile(architecture: Architecture): Promise<Uint8Array> {
  // The baseline also runs on older and simpler processors. ARM has only one kind.
  const target =
    architecture === "x64" ? "bun-linux-x64-baseline" : "bun-linux-arm64";
  const outfile = join(output, `snakeden-helper-${architecture}`);
  await Bun.build({
    entrypoints: [join(root, "src/helper/main.ts")],
    // Not minified, because the log shows the lines around an error.
    compile: {
      target,
      outfile,
      execArgv: ["--use-system-ca"],
      // It runs as root in any folder, so it must not read settings from there.
      autoloadDotenv: false,
      autoloadBunfig: false,
    },
  });
  const program = await Bun.file(outfile).bytes();
  await rm(outfile);
  // Bun takes the C library of the system that builds, and offers no other one for Linux.
  if (Buffer.from(program.subarray(0, 4096)).includes("ld-musl")) {
    fail(
      "This program would only run on Alpine. Build it on a system with glibc, such as the Debian image of Bun.",
    );
  }
  return program;
}

/** Undefined without a key, as in a build for a pull request. */
function readSigner(): KeyPair | undefined {
  const privateKey = process.env.HELPER_RELEASE_KEY?.trim();
  if (!privateKey) return undefined;
  if (!releaseKey) {
    fail(
      'HELPER_RELEASE_KEY is set, but src/helper/release-key.ts has no key. Run "bun scripts/build-helper.ts new-key".',
    );
  }
  const keys = { privateKey, publicKey: releaseKey };
  if (!isKeyPair(keys)) {
    fail("HELPER_RELEASE_KEY doesn't belong to src/helper/release-key.ts.");
  }
  return keys;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
