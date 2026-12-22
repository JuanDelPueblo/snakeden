import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
} from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import type { KomodoAccess } from "./protocol.ts";
import { run as runBriefly } from "./run.ts";
import { writeSafely } from "./store.ts";
import { HelperProblem, type Step } from "./system.ts";
import { isOlder, plainVersion } from "./versions.ts";

/** What this file needs from the machine. Only tests change it. */
export type Place = {
  /** Everything of Komodo. Docker opens the files of an app at the same path as Periphery. */
  root: string;
  container: string;
  /** Holds the certificate of an authority of one's own. */
  certificates: string;
  /** How long Periphery may take to reach Komodo. */
  patienceMs: number;
  /** Tests run where the Komodo that they test has its own Periphery. */
  besideOthers?: true;
};
const machine: Place = {
  root: "/etc/komodo",
  container: "snakeden-periphery",
  certificates: "/usr/local/share/ca-certificates",
  // Its container first renews the list of certificates, which a slow processor needs a while for.
  patienceMs: 180_000,
};

const image = "ghcr.io/moghtech/komodo-periphery";
/** Marks the container as one that this program made and may remove. */
const label = "snakeden.periphery";
const socket = "/var/run/docker.sock";

/** The keys have a folder of their own, because another Periphery may use the usual one. */
const filesIn = ({ root }: Place) => {
  const folder = join(root, "snakeden");
  return {
    folder,
    key: join(folder, "periphery.key"),
    next: join(folder, "periphery.next.key"),
    before: join(folder, "periphery.before.key"),
    core: join(folder, "core.pub"),
  };
};

/**
 * The public half of Periphery's key. Komodo changes the pair from time to time and writes the new one to
 * the same file, so the file is always right.
 */
export async function peripheryKey(place = machine): Promise<string> {
  const { key } = filesIn(place);
  return readPublicKey(key) ?? makeKey(key);
}

/**
 * The public half of the key to join with. With `renew` it's a new one, because this machine can be a copy
 * of another one. The old key stays in use until `usePeripheryKey`, in case joining fails.
 */
export async function offeredPeripheryKey(
  { renew }: { renew: boolean },
  place = machine,
): Promise<string> {
  const { key, next } = filesIn(place);
  const known = renew ? undefined : (readPublicKey(next) ?? readPublicKey(key));
  return known ?? makeKey(next);
}

/** The den knows the offered key now. `startPeriphery` has to follow. */
export function usePeripheryKey(place = machine): void {
  const { key, next } = filesIn(place);
  if (existsSync(next)) renameSync(next, key);
}

function makeKey(path: string): string {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  writeSafely(
    path,
    privateKey.export({ format: "pem", type: "pkcs8" }) as string,
  );
  return inBase64(publicKey);
}

function readPublicKey(path: string): string | undefined {
  try {
    const key = createPrivateKey(readFileSync(path, "utf8"));
    return key.asymmetricKeyType === "x25519"
      ? inBase64(createPublicKey(key))
      : undefined;
  } catch {
    return undefined;
  }
}

const inBase64 = (key: KeyObject) =>
  key.export({ format: "der", type: "spki" }).toString("base64");

/** Why Periphery can't run on this machine. */
export async function appsProblem(
  place = machine,
): Promise<string | undefined> {
  const again = "and run a new command from SnakeDen here.";
  if (!find("docker")) {
    return `Docker isn't installed. Install it, ${again}`;
  }
  if (/podman/i.test((await docker("--version")).out)) {
    return `The command docker belongs to Podman. Install Docker instead, ${again}`;
  }
  // Without an answer from the service itself, this fails.
  if (!(await docker("version", "--format={{.Server.Version}}")).ok) {
    return `Docker isn't running. Start it, ${again}`;
  }
  return place.besideOthers ? undefined : await findAnother(place);
}

/**
 * Starts Periphery, which connects to Komodo and listens on no port. It replaces the one from before. It
 * isn't part of a Compose project, so it doesn't show up as an app.
 */
export async function startPeriphery(
  { coreUrl, version, server, corePublicKey }: KomodoAccess,
  place = machine,
): Promise<void> {
  const problem = await appsProblem(place);
  if (problem) throw new HelperProblem(problem);

  const { core } = filesIn(place);
  writeSafely(
    core,
    `-----BEGIN PUBLIC KEY-----\n${corePublicKey}\n-----END PUBLIC KEY-----\n`,
  );
  mkdirSync(place.certificates, { recursive: true });

  if (!(await hasImage(version))) {
    console.log(`Downloading Periphery ${version}`);
    await download(version);
  }
  await removeContainer(place);
  // What is left of an update has nothing to come back to.
  await removeContainer(beforeOf(place));
  rmSync(filesIn(place).before, { force: true });
  await runContainer({ coreUrl, version, server }, place);
  await waitUntilConnected(coreUrl, place);
}

const hasImage = async (version: string) =>
  (await docker("image", "inspect", `${image}:${version}`)).ok;

async function download(version: string): Promise<void> {
  needed(
    // One that hangs would keep everything else on this machine waiting.
    await run(
      ["docker", "pull", "--quiet", `${image}:${version}`],
      20 * 60_000,
    ),
    `Couldn't download Periphery ${version}.`,
  );
}

async function runContainer(
  { coreUrl, version, server }: Omit<KomodoAccess, "corePublicKey">,
  place: Place,
): Promise<void> {
  const { key, core } = filesIn(place);
  const settings = {
    PERIPHERY_CORE_ADDRESS: coreUrl,
    PERIPHERY_CONNECT_AS: server,
    PERIPHERY_SERVER_ENABLED: "false",
    PERIPHERY_ROOT_DIRECTORY: place.root,
    PERIPHERY_PRIVATE_KEY: `file:${key}`,
    PERIPHERY_CORE_PUBLIC_KEYS: `file:${core}`,
    // In a container, this is the disk that holds the data of the apps.
    PERIPHERY_INCLUDE_DISK_MOUNTS: "/etc/hostname",
  };
  const volumes = [
    `${socket}:/var/run/docker.sock`,
    "/proc:/proc",
    `${place.root}:${place.root}`,
    `${place.certificates}:/usr/local/share/ca-certificates:ro`,
  ];
  needed(
    await docker(
      "run",
      "--detach",
      `--name=${place.container}`,
      `--label=${label}=${version}`,
      "--init",
      "--restart=unless-stopped",
      ...Object.entries(settings).map(
        ([name, value]) => `--env=${name}=${value}`,
      ),
      ...volumes.map((volume) => `--volume=${volume}`),
      `${image}:${version}`,
    ),
    "Couldn't start Periphery.",
  );
}

/** The one from before an update waits here until the new one has connected. */
const beforeOf = (place: Place): Place => ({
  ...place,
  container: `${place.container}-before`,
});

/** The version of the Periphery that this program has started. Undefined without one. */
export async function peripheryVersion(
  place = machine,
): Promise<string | undefined> {
  const command = [
    "docker",
    "ps",
    "--all",
    `--filter=name=^/${place.container}$`,
    `--filter=label=${label}`,
    `--format={{.Label "${label}"}}`,
  ];
  const { out } = await runBriefly(command, { timeoutMs: 10_000 }).catch(
    () => ({ out: "" }),
  );
  return plainVersion.exec(out.trim())?.[0];
}

/**
 * Brings Periphery to the version of the Core that it is connected to. Core says itself which one that is,
 * at the address that this machine got when it joined, so nobody else can choose. The apps don't notice.
 */
export async function updatePeriphery(
  step: Step,
  place = machine,
): Promise<void> {
  await repairPeriphery(place);
  const own = await peripheryVersion(place);
  const access = own && (await accessOf(place));
  if (!access) {
    throw new HelperProblem("SnakeDen didn't set up Komodo on this machine.");
  }
  step("Asking Komodo for its version");
  const version = await askCore(access.coreUrl);
  // Periphery can't go back: a newer one changes its key so that an older one can't read it.
  if (!isOlder(own, version)) return;
  if (!(await hasImage(version))) {
    step("Downloading the new version");
    try {
      await download(version);
    } catch (error) {
      console.error(error);
      throw new HelperProblem(
        "Couldn't download the new version. Check the internet connection of this machine.",
      );
    }
  }

  step("Waiting until the new version connects");
  const { key, before } = filesIn(place);
  const old = beforeOf(place);
  writeSafely(before, readFileSync(key, "utf8"));
  needed(await docker("stop", place.container), "Couldn't stop Periphery.");
  needed(
    await docker("rename", place.container, old.container),
    "Couldn't put the old Periphery aside.",
  );
  try {
    await runContainer({ ...access, version }, place);
    await waitUntilConnected(access.coreUrl, place);
  } catch (error) {
    console.error("The new Periphery didn't connect:", error);
    if (!(await keepNew(place))) {
      await goBack(place);
      throw new HelperProblem(
        "The new version couldn't connect to Komodo, so the old one is back.",
      );
    }
  }
  await dropBefore(place);
}

/** The copy of the key is there from before the old one stops until all is well. */
export const needsRepair = (place = machine) =>
  existsSync(filesIn(place).before);

/** Ends an update that was cut off, for example by a power failure. */
export async function repairPeriphery(place = machine): Promise<void> {
  if (!needsRepair(place)) return;
  if (await exists(beforeOf(place))) {
    if (await exists(place)) {
      // It may be about to log in, for example when Docker has just started it again.
      await docker("start", place.container);
      const { coreUrl } = await accessOf(place);
      await waitUntilConnected(coreUrl, place).catch(() => {});
    }
    if (!(await keepNew(place))) return goBack(place);
  } else {
    // The old one was stopped and still has its name, or the new one has already taken its place.
    needed(await docker("start", place.container), "Couldn't start Periphery.");
  }
  await dropBefore(place);
}

/**
 * Whether the new one has logged in. Komodo refuses the old one from then on for good, so this first makes
 * sure that the new one can't do it a moment later.
 */
async function keepNew(place: Place): Promise<boolean> {
  await docker("stop", place.container);
  if (!(await hasConnected(place))) return false;
  needed(await docker("start", place.container), "Couldn't start Periphery.");
  return true;
}

async function goBack(place: Place): Promise<void> {
  const { key, before } = filesIn(place);
  const old = beforeOf(place);
  // The new one may have changed its key.
  const kept = readFileSync(before, "utf8");
  if (!kept) throw new HelperProblem("The copy of the key is empty.");
  await removeContainer(place);
  writeSafely(key, kept);
  needed(
    await docker("rename", old.container, place.container),
    "Couldn't bring the old Periphery back.",
  );
  needed(
    await docker("start", place.container),
    "Couldn't start the old Periphery.",
  );
  rmSync(before, { force: true });
}

async function dropBefore(place: Place): Promise<void> {
  const used = await removeContainer(beforeOf(place));
  // It takes much space. It stays when something else needs it.
  if (used) await docker("image", "rm", used);
  rmSync(filesIn(place).before, { force: true });
}

const exists = async ({ container }: Place) =>
  (await docker("container", "inspect", "--format={{.Id}}", container)).ok;

async function hasConnected({ container }: Place): Promise<boolean> {
  const { ok, out, error } = await docker("logs", container);
  return ok && (out + error).includes(connected);
}

/** Where the Periphery that runs here connects to, and under which name. */
async function accessOf({
  container,
}: Place): Promise<{ coreUrl: string; server: string }> {
  const settings = needed(
    await docker(
      "container",
      "inspect",
      "--format={{range .Config.Env}}{{println .}}{{end}}",
      container,
    ),
    "Couldn't read the settings of Periphery.",
  ).split("\n");
  const valueOf = (name: string) =>
    settings
      .find((line) => line.startsWith(`${name}=`))
      ?.slice(name.length + 1) ?? "";
  return {
    coreUrl: valueOf("PERIPHERY_CORE_ADDRESS"),
    server: valueOf("PERIPHERY_CONNECT_AS"),
  };
}

async function askCore(coreUrl: string): Promise<string> {
  try {
    const answer = await fetch(`${coreUrl}/version`, {
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    const version = answer.ok && (await answer.text()).trim();
    if (version && plainVersion.test(version)) return version;
  } catch (error) {
    console.error("Komodo didn't say its version:", error);
  }
  throw new HelperProblem(
    `Komodo doesn't tell its version at ${coreUrl}. Check that this machine can reach it.`,
  );
}

/** Docker, the apps and their files stay, and so does a Periphery that this program didn't start. */
export async function removePeriphery(place = machine): Promise<void> {
  const { folder, core } = filesIn(place);
  if (find("docker")) {
    const answers = (await docker("version", "--format={{.Server.Version}}"))
      .ok;
    // It gets this file when it starts, so without it there is nothing to remove.
    if (!answers && existsSync(core)) {
      throw new HelperProblem(
        "Periphery can't be removed while Docker is stopped, so start Docker and try again.",
      );
    }
    if (answers) await removeContainer(beforeOf(place));
    const used = answers ? await removeContainer(place) : undefined;
    if (used) {
      // It takes much space, and nothing else needs it. It stays when that isn't true.
      await docker("image", "rm", used);
      removeNotes(place);
    }
  }
  rmSync(folder, { recursive: true, force: true });
}

/** Periphery notes there what it knows about the key of Komodo. */
function removeNotes({ root }: Place): void {
  const keys = join(root, "keys");
  rmSync(join(keys, "core.pq"), { force: true });
  try {
    rmdirSync(keys);
  } catch {
    // It doesn't exist, or belongs to something else too.
  }
}

/** Returns the image that it used, or undefined when there was no container. */
async function removeContainer({
  container,
}: Place): Promise<string | undefined> {
  const list = needed(
    await docker(
      "ps",
      "--all",
      `--filter=name=^/${container}$`,
      `--filter=label=${label}`,
      "--format={{.Image}}",
    ),
    "Couldn't ask Docker for Periphery.",
  );
  if (!list) return undefined;
  needed(await docker("rm", "--force", container), "Couldn't stop Periphery.");
  return list;
}

/** Two would fight over the same files, and only its owner knows what the other one is for. */
async function findAnother({ container }: Place): Promise<string | undefined> {
  const list = needed(
    await docker(
      "ps",
      "--all",
      `--format={{.Names}}\t{{.Image}}\t{{.Label "${label}"}}`,
    ),
    "Couldn't ask Docker for its containers.",
  );
  const other = list
    .split("\n")
    .map((line) => line.split("\t"))
    .find(
      ([name, used, mark]) =>
        !mark && (name === container || used?.includes("komodo-periphery")),
    );
  if (other) {
    return `This machine already has a Periphery in the container ${other[0]}. Remove it first if you don't need it.`;
  }
  const unit = "periphery.service";
  if (find("systemctl") && (await run(["systemctl", "is-active", unit])).ok) {
    return `This machine already has a Periphery that runs as ${unit}. Remove it first if you don't need it.`;
  }
  return undefined;
}

const connected = "Logged in to Komodo Core";

/** Without this, a wrong address or certificate would only show as a machine without apps. */
async function waitUntilConnected(
  coreUrl: string,
  { container, patienceMs }: Place,
) {
  const start = performance.now();
  for (;;) {
    const { out, error } = await docker("logs", "--tail=50", container);
    const lines = Bun.stripANSI(out + error).split("\n");
    if (lines.some((line) => line.includes(connected))) return;
    const reason = lines
      .findLast((line) => /\b(WARN|ERROR)\b/.test(line))
      ?.replace(/^\S+\s+(WARN|ERROR)\s+/, "")
      .slice(0, 300);
    // It goes on trying, but one that already says what is wrong rarely gets further.
    const patience = reason ? patienceMs / 6 : patienceMs;
    if (performance.now() - start > patience) {
      throw new HelperProblem(
        `Periphery can't connect to Komodo at ${coreUrl}. ${reason ? `It says: ${reason}` : `See "docker logs ${container}".`}`,
      );
    }
    await Bun.sleep(500);
  }
}

type Result = { ok: boolean; out: string; error: string };

const find = (program: string) =>
  Bun.which(program, { PATH: process.env.PATH ?? "" });
const docker = (...options: string[]) => run(["docker", ...options]);

async function run(
  [program = "", ...rest]: string[],
  timeout?: number,
): Promise<Result> {
  const child = Bun.spawn([find(program) ?? program, ...rest], {
    timeout,
    stdin: "ignore",
    stderr: "pipe",
    env: { ...process.env, LC_ALL: "C" },
  });
  const [out, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { ok: code === 0, out: out.trim(), error: error.trim() };
}

function needed({ ok, out, error }: Result, problem: string): string {
  if (ok) return out;
  // Docker's last line can be a hint about its help.
  const reason = error.split("\n").find((line) => line.trim()) ?? "";
  throw new HelperProblem(`${problem} ${reason}`.trim());
}
