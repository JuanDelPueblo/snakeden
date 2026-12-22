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
import { writeSafely } from "./store.ts";
import { HelperProblem } from "./system.ts";

/** What this file needs from the machine. Only tests change it. */
export type Place = {
  /** Everything of Komodo. Docker opens the files of an app at the same path as Periphery. */
  root: string;
  container: string;
  /** Secrets of apps that aren't in Git. Only root can open it. */
  secrets: string;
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
  secrets: "/etc/snakeden/secrets/apps",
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
 * Starts Periphery, which connects to Komodo and listens on no port. It replaces the one from before, so
 * whoever updates Komodo can call it again with the same access and another `version`. It isn't part of a
 * Compose project, so it doesn't show up as an app.
 */
export async function startPeriphery(
  { coreUrl, version, server, corePublicKey }: KomodoAccess,
  place = machine,
): Promise<void> {
  const problem = await appsProblem(place);
  if (problem) throw new HelperProblem(problem);

  const { key, core } = filesIn(place);
  writeSafely(
    core,
    `-----BEGIN PUBLIC KEY-----\n${corePublicKey}\n-----END PUBLIC KEY-----\n`,
  );
  mkdirSync(place.secrets, { recursive: true, mode: 0o700 });
  mkdirSync(place.certificates, { recursive: true });

  const wanted = `${image}:${version}`;
  if (!(await docker("image", "inspect", wanted)).ok) {
    console.log(`Downloading Periphery ${version}`);
    needed(
      await docker("pull", "--quiet", wanted),
      `Couldn't download Periphery ${version}.`,
    );
  }
  await removeContainer(place);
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
    `${place.secrets}:${place.secrets}:ro`,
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
      wanted,
    ),
    "Couldn't start Periphery.",
  );
  await waitUntilConnected(coreUrl, place);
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
  if (find("systemctl") && (await run("systemctl", "is-active", unit)).ok) {
    return `This machine already has a Periphery that runs as ${unit}. Remove it first if you don't need it.`;
  }
  return undefined;
}

/** Without this, a wrong address or certificate would only show as a machine without apps. */
async function waitUntilConnected(
  coreUrl: string,
  { container, patienceMs }: Place,
) {
  const start = performance.now();
  for (;;) {
    const { out, error } = await docker("logs", "--tail=50", container);
    const lines = Bun.stripANSI(out + error).split("\n");
    if (lines.some((line) => line.includes("Logged in to Komodo Core"))) return;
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
const docker = (...options: string[]) => run("docker", ...options);

async function run(program: string, ...rest: string[]): Promise<Result> {
  const child = Bun.spawn([find(program) ?? program, ...rest], {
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
