import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appsProblem,
  offeredPeripheryKey,
  peripheryKey,
  needsRepair,
  peripheryVersion,
  type Place,
  removePeriphery,
  repairPeriphery,
  updatePeriphery,
  usePeripheryKey,
} from "./periphery.ts";

const folder = mkdtempSync(join(tmpdir(), "snakeden-periphery-"));
afterEach(() => rmSync(folder, { recursive: true, force: true }));
const place = {
  root: join(folder, "komodo"),
  container: "snakeden-periphery",
} as Place;

const path = process.env.PATH;
afterEach(() => void (process.env.PATH = path));
/** Puts a pretend Docker first. `script` gets what Docker is asked as its arguments. */
function pretendDocker(script: string): void {
  const programs = join(folder, "bin");
  mkdirSync(programs, { recursive: true });
  writeFileSync(join(programs, "docker"), `#!/bin/sh\n${script}\n`, {
    mode: 0o755,
  });
  process.env.PATH = `${programs}:${path}`;
}
const stopped = `case "$1" in --version) echo "Docker version 29";; *) echo "Cannot connect" >&2; exit 1;; esac`;
/** Answers with these containers. */
const running = (containers: string) =>
  `case "$1" in ps) printf '${containers}';; *) echo 29;; esac`;

// komodo.test.ts starts a real Periphery with it.
test("the key is made once, only for root, and follows the file", async () => {
  const first = await peripheryKey(place);
  expect(first).toMatch(/^MCowBQYDK2VuAyEA[A-Za-z0-9+/]{43}=$/);
  expect(await peripheryKey(place)).toBe(first);
  const own = join(place.root, "snakeden");
  expect(readdirSync(own)).toEqual(["periphery.key"]);
  const key = join(own, "periphery.key");
  expect(statSync(key).mode & 0o777).toBe(0o600);
  expect(statSync(own).mode & 0o777).toBe(0o700);

  await Bun.write(key, "damaged");
  const second = await peripheryKey(place);
  expect(second).not.toBe(first);
  expect(await peripheryKey(place)).toBe(second);

  // Komodo changed the key.
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  await Bun.write(key, privateKey.export({ format: "pem", type: "pkcs8" }));
  expect(await peripheryKey(place)).toBe(
    publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  );
});

test("joining anew offers a new key, and the old one stays until it's accepted", async () => {
  const old = await peripheryKey(place);
  const offered = await offeredPeripheryKey({ renew: true }, place);
  expect(offered).not.toBe(old);
  expect(await peripheryKey(place)).toBe(old);
  // The same command again.
  expect(await offeredPeripheryKey({ renew: false }, place)).toBe(offered);
  usePeripheryKey(place);
  expect(await peripheryKey(place)).toBe(offered);
  usePeripheryKey(place);
  expect(await offeredPeripheryKey({ renew: false }, place)).toBe(offered);
});

test("finds out why apps can't run before the machine joins", async () => {
  process.env.PATH = join(folder, "nothing");
  expect(await appsProblem(place)).toContain("Docker isn't installed.");
  pretendDocker("echo podman version 5");
  expect(await appsProblem(place)).toContain("Podman");
  pretendDocker(stopped);
  expect(await appsProblem(place)).toContain("Docker isn't running.");
  pretendDocker(running("other\\tghcr.io/moghtech/komodo-periphery:2\\t\\n"));
  expect(await appsProblem(place)).toContain("already has a Periphery");
  pretendDocker(running("snakeden-periphery\\tkomodo-periphery\\t2.4.0\\n"));
  expect(await appsProblem(place)).toBeUndefined();
});

test("removing leaves the notes of a Periphery that isn't ours", async () => {
  const notes = join(place.root, "keys", "core.pq");
  mkdirSync(join(place.root, "keys"), { recursive: true });
  writeFileSync(notes, "notes");
  await peripheryKey(place);
  pretendDocker(running(""));
  await removePeriphery(place);
  expect(existsSync(notes)).toBe(true);
  expect(existsSync(join(place.root, "snakeden"))).toBe(false);

  pretendDocker(running("komodo-periphery:2.4.0"));
  await removePeriphery(place);
  expect(existsSync(notes)).toBe(false);
});

test("removing waits for Docker when ours may still be there", async () => {
  pretendDocker(stopped);
  await peripheryKey(place);
  const core = join(place.root, "snakeden", "core.pub");
  writeFileSync(core, "key");
  await expect(removePeriphery(place)).rejects.toThrow(
    "Periphery can't be removed while Docker is stopped, so start Docker and try again.",
  );
  expect(existsSync(core)).toBe(true);

  // It never started, so there is nothing to wait for.
  rmSync(core);
  await removePeriphery(place);
  expect(existsSync(join(place.root, "snakeden"))).toBe(false);
});

/**
 * A Docker that remembers its containers, one file for each with its version and whether it runs. What a
 * new Periphery says is in the file `says`.
 */
const dockerWithMemory = (state: string) => `cd "${state}"
case "$1" in stop|start) [ -e "c-$2" ] || exit 1 ;; esac
echo "$*" >> asked
last() { for one in "$@"; do :; done; echo "$one"; }
case "$1" in
  --version) echo "Docker version 29" ;;
  image) case "$2" in inspect) [ -e "image-\${4##*:}" ] ;; *) : ;; esac ;;
  pull) [ -e offline ] && { echo "no such host" >&2; exit 1; }; touch "image-\${3##*:}" ;;
  stop) echo "$(cut -d' ' -f1 "c-$2") stopped" > "c-$2" ;;
  start) echo "$(cut -d' ' -f1 "c-$2") running" > "c-$2" ;;
  rename) mv "c-$2" "c-$3" ;;
  rm) rm -f "c-$3" ;;
  logs) name=$(last "$@"); [ -e "c-$name" ] || exit 1
    grep -q 2.4.0 "c-$name" && cat says || echo "Logged in to Komodo Core" ;;
  container) case "$3" in
    *Env*) echo PERIPHERY_CORE_ADDRESS=$(cat core); echo PERIPHERY_CONNECT_AS=attic ;;
    *) [ -e "c-$4" ] ;; esac ;;
  run) image=$(last "$@"); echo "changed by the new one" > "$(cat key)"; echo "\${image##*:} running" > c-snakeden-periphery ;;
  ps) name=snakeden-periphery; case "$*" in *"-before$"*) name=$name-before ;; esac; [ -e "c-$name" ] || exit 0
    case "$*" in *Image*) echo komodo-periphery ;; *) cut -d' ' -f1 "c-$name" ;; esac ;;
  *) echo 29 ;;
esac`;

describe("an update of Komodo", () => {
  const state = join(folder, "docker");
  const quick = {
    ...place,
    certificates: join(folder, "certificates"),
    patienceMs: 600,
  };
  const key = join(place.root, "snakeden", "periphery.key");
  let answer = () => new Response("2.4.0");
  const core = Bun.serve({ port: 0, fetch: () => answer() });
  afterAll(() => core.stop(true));
  const log = spyOn(console, "error").mockImplementation(() => {});
  afterAll(() => log.mockRestore());

  const file = (name: string) => readFileSync(join(state, name), "utf8").trim();
  const containers = () =>
    readdirSync(state)
      .filter((name) => name.startsWith("c-"))
      .map((name) => `${name.slice(2)} ${file(name)}`);
  const steps: string[] = [];
  const update = () => updatePeriphery((step) => steps.push(step), quick);

  beforeEach(async () => {
    steps.length = 0;
    answer = () => new Response("2.4.0\n");
    mkdirSync(state, { recursive: true });
    await peripheryKey(place);
    writeFileSync(key, "the old key");
    writeFileSync(join(state, "key"), key);
    writeFileSync(join(state, "core"), core.url.origin);
    writeFileSync(join(state, "says"), "Logged in to Komodo Core");
    writeFileSync(join(state, "c-snakeden-periphery"), "2.3.4 running");
    pretendDocker(dockerWithMemory(state));
  });

  test("brings the version that Core has, at the place it has always used", async () => {
    expect(await peripheryVersion(quick)).toBe("2.3.4");
    await update();
    expect(containers()).toEqual(["snakeden-periphery 2.4.0 running"]);
    expect(steps).toEqual([
      "Asking Komodo for its version",
      "Downloading the new version",
      "Waiting until the new version connects",
    ]);
    const asked = file("asked");
    expect(asked).toContain(`PERIPHERY_CORE_ADDRESS=${core.url.origin}`);
    expect(asked).toContain("PERIPHERY_CONNECT_AS=attic");
    expect(needsRepair(quick)).toBe(false);
    // A second time, there is nothing to do.
    await update();
    expect(file("asked").match(/^run /gm)).toHaveLength(1);
  });

  test("leaves everything alone when Core is older, says something odd or isn't there", async () => {
    answer = () => new Response("2.3.3");
    await update();
    for (const odd of [
      "latest",
      "2.4.0@sha256:0",
      "<html>",
      "9.9.9 --privileged",
    ]) {
      answer = () => new Response(odd);
      await expect(update()).rejects.toThrow("doesn't tell its version");
    }
    answer = () => Response.redirect("https://example.com/version");
    await expect(update()).rejects.toThrow("doesn't tell its version");
    writeFileSync(join(state, "offline"), "");
    answer = () => new Response("2.4.0");
    await expect(update()).rejects.toThrow(
      "Couldn't download the new version.",
    );
    expect(containers()).toEqual(["snakeden-periphery 2.3.4 running"]);
    expect(file("asked")).not.toMatch(/^(stop|run|rm) /m);
    expect(readFileSync(key, "utf8")).toBe("the old key");
  });

  test("brings the old one back with its key when the new one doesn't connect", async () => {
    writeFileSync(join(state, "says"), "2026 WARN Failed to login");
    await expect(update()).rejects.toThrow(
      "The new version couldn't connect to Komodo, so the old one is back.",
    );
    expect(containers()).toEqual(["snakeden-periphery 2.3.4 running"]);
    expect(readFileSync(key, "utf8")).toBe("the old key");
    expect(needsRepair(quick)).toBe(false);
  });

  test("ends well after it was cut off at any moment", async () => {
    const before = join(place.root, "snakeden", "periphery.before.key");
    const cutOff = (main: string | undefined, old: string | undefined) => {
      for (const name of containers()) {
        rmSync(join(state, `c-${name.split(" ")[0]}`));
      }
      if (main) writeFileSync(join(state, "c-snakeden-periphery"), main);
      if (old) writeFileSync(join(state, "c-snakeden-periphery-before"), old);
      writeFileSync(key, "maybe changed");
      writeFileSync(before, "the old key");
    };
    const oldIsBack = ["snakeden-periphery 2.3.4 running"];
    cutOff("2.3.4 stopped", undefined);
    await repairPeriphery(quick);
    expect(containers()).toEqual(oldIsBack);

    cutOff(undefined, "2.3.4 stopped");
    await repairPeriphery(quick);
    expect(containers()).toEqual(oldIsBack);
    expect(readFileSync(key, "utf8")).toBe("the old key");

    // Komodo knows the new one already, and refuses the old one from then on.
    cutOff("2.4.0 running", "2.3.4 stopped");
    await repairPeriphery(quick);
    expect(containers()).toEqual(["snakeden-periphery 2.4.0 running"]);
    expect(readFileSync(key, "utf8")).toBe("maybe changed");

    // It logs in while the helper looks.
    writeFileSync(join(state, "says"), "nothing yet");
    cutOff("2.4.0 running", "2.3.4 stopped");
    setTimeout(
      () => writeFileSync(join(state, "says"), "Logged in to Komodo Core"),
      200,
    );
    await repairPeriphery(quick);
    expect(containers()).toEqual(["snakeden-periphery 2.4.0 running"]);

    writeFileSync(join(state, "says"), "nothing yet");
    cutOff("2.4.0 running", "2.3.4 stopped");
    await repairPeriphery(quick);
    expect(containers()).toEqual(oldIsBack);
    expect(needsRepair(quick)).toBe(false);

    // A copy that a power failure has emptied must not take the place of the key.
    cutOff(undefined, "2.3.4 stopped");
    writeFileSync(before, "");
    await expect(repairPeriphery(quick)).rejects.toThrow("is empty");
    expect(readFileSync(key, "utf8")).toBe("maybe changed");
  });

  test("never touches a Periphery that somebody else set up", async () => {
    rmSync(join(state, "c-snakeden-periphery"));
    expect(await peripheryVersion(quick)).toBeUndefined();
    await expect(update()).rejects.toThrow("SnakeDen didn't set up Komodo");
  });
});
