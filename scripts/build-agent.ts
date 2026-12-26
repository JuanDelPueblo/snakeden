/**
 * Builds the program that runs on machines, for each processor, into `dist/agent`. With the private
 * release key in AGENT_RELEASE_KEY, it also signs them, so that machines can update by themselves.
 * SNAKEDEN_VERSION is the version of the image, and its last number becomes that of the program. A machine
 * takes a program only when its number is higher.
 *
 * bun scripts/build-agent.ts [--only x64]
 * bun scripts/build-agent.ts new-key
 */
import { copyFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import {
  type Architecture,
  architectures,
  type Release,
} from "../src/agent/protocol.ts";
import { releaseKey } from "../src/agent/release-key.ts";
import {
  isKeyPair,
  type KeyPair,
  newKeyPair,
  releaseText,
  signText,
} from "../src/agent/seal.ts";

const root = join(import.meta.dir, "..");
const output = join(root, "dist/agent");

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
      "There is a release key already. Machines trust only that one. To replace it anyway, first set it to undefined in src/agent/release-key.ts.",
    );
  }
  const { publicKey, privateKey } = newKeyPair();
  const path = join(root, "src/agent/release-key.ts");
  const source = await Bun.file(path).text();
  const changed = source.replace("= undefined;", `=\n  "${publicKey}";`);
  if (changed === source)
    fail(`Couldn't find the place for the key in ${path}.`);
  await Bun.write(path, changed);
  console.log(privateKey);
  console.error(
    "This is the private key. Put it into the GitHub secret AGENT_RELEASE_KEY and into a safe place, and commit src/agent/release-key.ts.",
  );
}

async function build(only: string | undefined): Promise<void> {
  const wanted = architectures.filter((one) => !only || one === only);
  if (wanted.length === 0) {
    fail(`--only takes one of ${architectures.join(", ")}.`);
  }
  const signer = readSigner();
  const version = readVersion();
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });

  const programs: Partial<
    Record<Architecture, { release: Release; signature?: string }>
  > = {};
  for (const architecture of wanted) {
    const program = await compile(architecture, version);
    const release: Release = {
      version,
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
    await Bun.write(join(output, `snakeden-${architecture}.gz`), packed);
    const megabytes = (packed.length / 1e6).toFixed(0);
    console.log(
      `Built the agent for ${architecture}, version ${version}, ${megabytes} MB, ${signer ? "signed" : "not signed"}`,
    );
  }
  const script = await Bun.file(join(root, "src/agent/install.sh")).text();
  // With it, the script knows when the program on a machine is the right one already.
  const ready = script.replace(/^wanted=''$/m, `wanted='snakeden ${version}'`);
  if (ready === script) fail("Couldn't find the place for the version.");
  await Bun.write(join(output, "install.sh"), ready);
  await copyFile(
    join(root, "src/agent/install-command.sh"),
    join(output, "install-command.sh"),
  );
  await Bun.write(
    join(output, "releases.json"),
    `${JSON.stringify({ version, programs }, null, 2)}\n`,
  );
}

async function compile(
  architecture: Architecture,
  version: number,
): Promise<Uint8Array> {
  // The baseline also runs on older and simpler processors. ARM has only one kind.
  const target =
    architecture === "x64" ? "bun-linux-x64-baseline" : "bun-linux-arm64";
  const outfile = join(output, `snakeden-${architecture}`);
  // `snakeden setup` starts the den of this version. A build without them can only be told which one.
  const { SNAKEDEN_VERSION } = process.env;
  await Bun.build({
    entrypoints: [join(root, "src/agent/main.ts")],
    define: {
      "process.env.AGENT_VERSION": `"${version}"`,
      ...(SNAKEDEN_VERSION && {
        SNAKEDEN_VERSION: JSON.stringify(SNAKEDEN_VERSION),
      }),
    },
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
      "This program would only run on Alpine. Build it on a system with glibc.",
    );
  }
  return program;
}

/** The number of the build. Without one, as on a computer of a developer, it's 1. */
function readVersion(): number {
  const version = process.env.SNAKEDEN_VERSION || "0.1.1";
  const number = Number(/^\d+\.\d+\.(\d{1,9})$/.exec(version)?.[1]);
  if (!(number > 0)) fail("SNAKEDEN_VERSION must look like 0.1.123.");
  return number;
}

/** Undefined without a key, as in a build for a pull request. */
function readSigner(): KeyPair | undefined {
  const privateKey = process.env.AGENT_RELEASE_KEY?.trim();
  if (!privateKey) {
    if (releaseKey && process.env.SNAKEDEN_RELEASE === "true") {
      fail("Set AGENT_RELEASE_KEY to sign the agent for this release.");
    }
    return undefined;
  }
  if (!releaseKey) {
    fail(
      'AGENT_RELEASE_KEY is set, but src/agent/release-key.ts has no key. Run "bun scripts/build-agent.ts new-key".',
    );
  }
  const keys = { privateKey, publicKey: releaseKey };
  if (!isKeyPair(keys)) {
    fail("AGENT_RELEASE_KEY doesn't belong to src/agent/release-key.ts.");
  }
  return keys;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
