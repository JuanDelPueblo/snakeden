import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { $ } from "bun";
import { checkFolder, isInside, jobFile, type Task } from "./jobs.ts";

type Service = {
  command: string[];
  environment: Record<string, string>;
  volumes: { source: string; target: string }[];
};

/** What Compose would run, with the dollar signs that it takes away. */
function serviceOf(id: string, task: Task): Service {
  const file = jobFile(id, task).replaceAll("$$", "$");
  return (JSON.parse(file) as { services: { job: Service } }).services.job;
}

const path = "/srv/apps/films";
const mark = "3f0c";

test("only a plain folder inside of another one can hold data", () => {
  expect(checkFolder("/srv/apps/films/")).toBe(path);
  expect(checkFolder("/mnt/tank/My apps/films")).toBe(
    "/mnt/tank/My apps/films",
  );
  for (const wrong of [
    "",
    "/",
    "/srv",
    "srv/apps",
    "/srv/../etc/films",
    "/srv//films",
    "/etc/films",
    "/usr/share/films",
    "/srv/films\nevil",
  ]) {
    expect(() => checkFolder(wrong)).toThrow("can't be a folder for data");
  }
});

test("folders are compared by whole names", () => {
  expect(isInside("/srv/films/data", "/srv/films/")).toBe(true);
  expect(isInside("/srv/films/", "/srv/films")).toBe(true);
  expect(isInside("/srv/films2", "/srv/films")).toBe(false);
  expect(isInside("/srv", "/srv/films")).toBe(false);
});

test("nothing that differs between two jobs is part of their script", () => {
  const evil = "/srv/a$(id)'\"`;[[SECRET]]/x${HOME} y";
  const plain = serviceOf("1", { kind: "delete", path, mark });
  const other = serviceOf("2", { kind: "delete", path: evil, mark });
  expect(other.command).toEqual(plain.command);
  expect(other.environment.NAME).toBe("x${HOME} y");
  expect(other.volumes[0]!.source).toBe("/srv/a$(id)'\"`;[[SECRET]]");
  // Compose would fill in anything after a single dollar sign.
  const file = jobFile("2", { kind: "delete", path: evil, mark });
  expect(file.replaceAll("$$", "")).not.toContain("$");
});

test("strange values are refused before anything runs", () => {
  const make = (more: object) =>
    jobFile("1", { kind: "make", path, mark, folders: [], ...more } as Task);
  for (const more of [
    { mark: "a b" },
    { mark: "" },
    { owner: "root" },
    { owner: "1000:$(id)" },
    { folders: ["../up"] },
    { folders: ["a/../../b"] },
    { folders: ["/root"] },
    { folders: ["a//b"] },
    { folders: ["a\nb"] },
    { folders: ["."] },
  ]) {
    expect(() => make(more)).toThrow("can't do itself");
  }
  expect(() => make({ folders: ["config", "..data", "a/b c"] })).not.toThrow();
  const copy = (from: string) =>
    jobFile("1", { kind: "copy-back", path, from });
  expect(() => copy("/srv/apps/films/.old")).toThrow("into itself");
  expect(() => copy("/srv/apps")).toThrow("into itself");
});

test("a job sees only the folders that it needs and has few rights", () => {
  const file = JSON.parse(jobFile("1", { kind: "measure", path })) as {
    services: { job: object };
  };
  expect(file.services.job).toMatchObject({
    network_mode: "none",
    read_only: true,
    restart: "no",
    cap_drop: ["ALL"],
    cap_add: ["DAC_READ_SEARCH"],
    security_opt: ["no-new-privileges:true"],
    volumes: [
      {
        source: "/srv/apps",
        target: "/parent",
        read_only: true,
        bind: { create_host_path: false },
      },
    ],
  });
});

test("only the file .env in the folder of the app itself can be named", () => {
  const work = (folder: string, ending = "home/films") =>
    serviceOf("1", { kind: "delete-env", path: folder, ending });
  const { volumes, environment } = work("/etc/komodo/repos/a b/home/films");
  expect(volumes).toMatchObject([
    { source: "/etc/komodo/repos/a b/home/films", target: "/folder" },
  ]);
  expect(environment).toEqual({ ENDING: "home/films" });
  for (const [folder, ending] of [
    ["/etc/komodo/repos/a/home/other", "home/films"],
    ["/etc/komodo/repos/a/myhome/films", "home/films"],
    ["/home/films", "home/films"],
    ["/etc/komodo/../home/films", "home/films"],
    ["/etc/komodo/home/films/", "home/films"],
    ["/etc/komodo", ""],
    ["/etc/komodo/a", "."],
    ["/etc/komodo/a/..", ".."],
    ["etc/home/films", "home/films"],
    ["/etc/a\nb/home/films", "home/films"],
  ] as const) {
    expect(() => work(folder, ending)).toThrow("can't do itself");
  }
});

/**
 * Runs the real scripts in one container, each in a world of its own processes, so that a killed one
 * leaves nothing running. It ends a script right before its Nth command, for every N.
 */
describe.skipIf(!process.env.KOMODO_TEST)("the scripts", () => {
  const name = "dentest-scripts";
  const image = serviceImage();

  beforeAll(async () => {
    await $`docker rm -f ${name}`.quiet().nothrow();
    await $`docker run -d --name ${name} --privileged --network none --init ${image} sleep infinity`.quiet();
  }, 120_000);
  afterAll(async () => {
    await $`docker rm -f ${name}`.quiet().nothrow();
  });

  const shell = async (script: string, ...args: string[]) => {
    const run = await $`docker exec ${name} bash -c ${script} test ${args}`
      .quiet()
      .nothrow();
    return {
      code: run.exitCode,
      out: run.stdout.toString(),
      error: run.stderr.toString(),
    };
  };

  /** A function \`job KILL\` that runs the task, and dies before the command with this number. */
  function asFunction(id: string, task: Task, called = "job"): string {
    const { command, environment } = serviceOf(id, task);
    const [, , script = "", ...names] = command;
    const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
    const values = Object.entries(environment)
      .map(([key, value]) => `${key}=${quote(value)}`)
      .join(" ");
    const trap = `n=0; set -T; trap '((++n != KILL)) || kill -9 $$' DEBUG\n`;
    return `${called}() {
  env ${values} KILL="$1" unshare --pid --fork --mount-proc sh -c 'bash -c "$@"; exit $?' sh ${quote(trap + script)} ${names.map(quote).join(" ")} 2>/dev/null
}\n`;
  }

  /** Dies everywhere once and goes on, until the script gets through. \`check\` runs after both. */
  const everywhere = (parts: {
    reset: string;
    between: string;
    check: string;
  }) =>
    `
fail() { echo "killed before command $kill: $1"; ls -laR $FOLDERS; exit 1; }
for ((kill = 1; kill < 1000; kill++)); do
  ${parts.reset}
  job $kill > /dev/null
  code=$?
  ${parts.between}
  job 0 > /tmp/said || fail "the second try ended with $?"
  grep -q '^snakeden ' /tmp/said || fail "it said nothing"
  ${parts.check}
  if [ $code = 0 ]; then echo "$kill steps"; exit 0; fi
done
exit 1`;

  test("make goes on wherever it was cut off", async () => {
    const task: Task = {
      kind: "make",
      path: "/srv/apps/films",
      mark,
      folders: ["config", "data/db"],
      owner: "1000:100",
    };
    const { code, out } = await shell(
      `FOLDERS=/parent\n${asFunction("1", task)}${everywhere({
        reset: "rm -rf /parent; mkdir /parent",
        between: "",
        check: `
  [ "$(cat /parent/films/.snakeden)" = ${mark} ] || fail mark
  [ "$(stat -c %u:%g /parent/films/config /parent/films/data/db /parent/films | tr '\\n' ' ')" = "1000:100 1000:100 0:0 " ] || fail owner
  [ "$(ls -A /parent)" = films ] && [ "$(ls -A /parent/films | tr '\\n' ' ')" = ".snakeden config data " ] || fail leftovers`,
      })}`,
    );
    expect({ code, out }).toEqual({
      code: 0,
      out: expect.stringMatching(/^\d+ steps\n$/),
    });
  }, 120_000);

  test("make refuses what belongs to something else", async () => {
    const task: Task = { kind: "make", path, mark, folders: ["config"] };
    const { out } = await shell(`${asFunction("1", task)}
try() { rm -rf /parent /elsewhere; mkdir /parent /elsewhere; eval "$1"; job 0 > /dev/null; echo "$?"; }
try 'mkdir /parent/films; touch /parent/films/photo'
try 'mkdir /parent/films; echo other > /parent/films/.snakeden'
try 'mkdir /parent/films; ln -s /elsewhere/mark /parent/films/.snakeden; echo ${mark} > /elsewhere/mark'
try 'ln -s /elsewhere /parent/films'
try 'touch /parent/films'
try 'mkdir /parent/films; echo ${mark} > /parent/films/.snakeden; ln -s /elsewhere /parent/films/config'
ls -A /elsewhere
try 'mkdir /parent/films'
try 'mkdir -p /parent/films/config; echo ${mark} > /parent/films/.snakeden; touch /parent/films/config/kept; chown 7:7 /parent/films/config'
stat -c %u /parent/films/config; ls /parent/films/config`);
    expect(out.trim().split("\n")).toEqual([
      ...["22", "22", "22", "20", "21", "20"],
      ...["0", "0", "7", "kept"],
    ]);
  }, 60_000);

  const copyTask: Task = {
    kind: "copy-back",
    path: "/srv/apps/films",
    from: "/mnt/copies/films",
  };
  const world = `
FOLDERS="/to /from"
rm -rf /from; mkdir -p /from/db /from/.hidden/deep "/from/a b"
echo old > /from/db/data; echo x > /from/.hidden/deep/x; echo $'n\\nn' > "/from/a b/$'new\\nline'"
ln -s ../outside /from/link; ln /from/db/data /from/db/hard
echo other-mark > /from/.snakeden; echo earlier > /from/.snakeden-restored
chown -R 999:998 /from/db; chmod 700 /from/db; chmod 2770 /from/.hidden; chmod 4755 /from/db/data; chown 5:6 /from; chmod 751 /from
mark() { rm -rf /to; mkdir -p /to/db /to/new; echo new > /to/db/data; echo n > /to/new/n; echo ${mark} > /to/.snakeden; touch /to/-rf; }
# Everything about a folder besides the den's own files.
facts() { (cd "$1"; find . ! -path './.snakeden*' \\( -type d -printf '%P %y %U:%G %m\\n' -o -printf '%P %y %U:%G %m %s %l %T@ %n\\n' \\) | sort; cat db/data); }
wanted=$(facts /from)
mark; before=$(cd /to; find . | sort; cat db/data)
is_restored() {
  [ "$(facts /to)" = "$wanted" ] || fail "the files differ"
  [ "$(cat /to/.snakeden)" = ${mark} ] || fail "the mark is gone"
  [ "$(cat /to/.snakeden-restored)" = "$1" ] || fail "no receipt"
  [ "$(cd /to; echo .snakeden*)" = ".snakeden .snakeden-restored" ] || fail "something is left"
}
`;

  test("a copy back is whole wherever it was cut off, and never happens twice", async () => {
    const { code, out } = await shell(
      `${asFunction("1", copyTask)}${world}${everywhere({
        reset: "mark",
        // Until the copy is complete, the app still has everything that it had.
        between: `
  if [ ! -e /to/.snakeden-copy/complete ] && [ ! -e /to/.snakeden-restored ]; then
    now=$(cd /to; find . ! -path './.snakeden-*' | sort; cat db/data)
    [ "$now" = "$before" ] || fail "the old files were touched"
  fi`,
        check: `
  is_restored 1
  echo used > /to/db/later
  job 0 > /dev/null || fail "asked again: $?"
  [ "$(cat /to/db/later)" = used ] || fail "it copied twice"`,
      })}`,
    );
    expect({ code, out }).toEqual({
      code: 0,
      out: expect.stringMatching(/^\d+ steps\n$/),
    });
  }, 240_000);

  test("another copy back first finishes the one that was cut off", async () => {
    const { code, out } = await shell(
      `${asFunction("1", copyTask, "first")}${asFunction("2", copyTask)}${asFunction("1", { kind: "stop-copy", path }, "stop")}${world}
fail() { echo "killed before command $kill: $1"; ls -laR $FOLDERS; exit 1; }
replaced=0; untouched=0; halfway=0
for ((kill = 1; kill < 1000; kill++)); do
  mark
  first $kill > /dev/null
  code=$?
  cp -a /to /saved
  # Giving it up works only before the swap or after it.
  said=$(stop 0); stopped=$?
  now=$(cd /to; find . ! -path './.snakeden-restored' | sort; cat db/data)
  case "$stopped $said" in
    "0 snakeden untouched") untouched=1; [ "$now" = "$before" ] || fail "it touched something" ;;
    "0 snakeden replaced") replaced=1; is_restored 1 ;;
    "27 ") halfway=1; [ "$(cd /to; find . | sort)" = "$(cd /saved; find . | sort)" ] || fail "it changed something halfway" ;;
    *) fail "stopping ended with $stopped $said" ;;
  esac
  rm -rf /to; mv /saved /to
  job 0 > /dev/null || fail "the other one ended with $?"
  is_restored 2
  if [ $code = 0 ]; then echo "$untouched$halfway$replaced"; exit 0; fi
done`,
    );
    expect({ code, out }).toEqual({ code: 0, out: "111\n" });
  }, 240_000);

  test("a copy back refuses what it can't do", async () => {
    const { out } = await shell(`${asFunction("1", copyTask)}${world}
mark; mkdir /to/disk; mount -t tmpfs none /to/disk; job 0; echo $?; umount /to/disk
mark; umount /to 2>/dev/null; mount -t tmpfs -o size=1m none /to; echo full > /to/kept; job 0; echo "$? $(ls -A /to)"; umount /to
rm -rf /from; job 0; echo $?`);
    expect(out.trim().split("\n")).toEqual(["24", "23 kept", "25"]);
  }, 60_000);

  const deletion: Task = { kind: "delete", path, mark };

  test("a deletion ends wherever it was cut off, and touches nothing else", async () => {
    const { code, out } = await shell(
      `FOLDERS=/parent\n${asFunction("1", deletion)}${everywhere({
        reset: `
  rm -rf /parent /outside; mkdir -p /parent/films/deep/er /parent/other /outside
  touch /parent/films/deep/er/x /parent/films/.hidden /parent/other/kept /outside/kept
  ln -s /outside /parent/films/link; ln -s /parent/other /parent/films/deep/link
  echo ${mark} > /parent/films/.snakeden; chown -R 1000:1000 /parent/films; chmod 500 /parent/films/deep`,
        between: `[ -e /parent/other/kept ] && [ -e /outside/kept ] || fail "it touched something else"`,
        check: `
  [ "$(ls -A /parent)" = other ] && [ -e /parent/other/kept ] && [ -e /outside/kept ] || fail "wrong files"
  job 0 > /dev/null || fail "asked again: $?"`,
      })}`,
    );
    expect({ code, out }).toEqual({
      code: 0,
      out: expect.stringMatching(/^\d+ steps\n$/),
    });
  }, 120_000);

  test("a deletion refuses everything without the mark, links and other disks", async () => {
    const { out } = await shell(`${asFunction("1", deletion)}
try() { rm -rf /parent /elsewhere; mkdir /parent /elsewhere; touch /elsewhere/kept; eval "$1"; job 0 > /dev/null; echo "$? $(ls -A /elsewhere) $(find /parent | wc -l)"; }
try 'mkdir /parent/films; touch /parent/films/x'
try 'mkdir /parent/films; echo other > /parent/films/.snakeden'
try 'echo ${mark} > /elsewhere/.snakeden; ln -s /elsewhere /parent/films'
try 'mkdir /parent/films; ln -s /elsewhere/.snakeden /parent/films/.snakeden; echo ${mark} > /elsewhere/.snakeden'
try 'ln -s /elsewhere /parent/.snakeden-delete-${mark}; echo ${mark} > /elsewhere/.snakeden'
try 'mkdir -p "/parent/films/a b"; echo ${mark} > /parent/films/.snakeden; mount --bind /elsewhere "/parent/films/a b"'
umount "/parent/films/a b"
try 'mkdir /parent/films; mount -t tmpfs none /parent/films; echo ${mark} > /parent/films/.snakeden'
umount /parent/films`);
    expect(out.trim().split("\n")).toEqual([
      "22 kept 3",
      "22 kept 3",
      "20 .snakeden",
      "kept 2",
      "22 .snakeden",
      "kept 3",
      "20 .snakeden",
      "kept 2",
      "24 kept 5",
      "24 kept 3",
    ]);
  }, 60_000);

  test("measuring counts what is there", async () => {
    const { out } = await shell(`${asFunction("1", { kind: "measure", path })}
rm -rf /parent /elsewhere; mkdir /parent /elsewhere; job 0; echo $?
ln -s /elsewhere /parent/films; job 0; echo $?; rm /parent/films
touch /parent/films; job 0; echo $?; rm /parent/films
mkdir /parent/films; head -c 3000000 /dev/zero > /parent/films/x; job 0`);
    const [code, link, file, result = ""] = out.trim().split("\n");
    expect([code, link, file]).toEqual(["25", "20", "21"]);
    const [, used, free] = /^snakeden (\d+) (\d+)$/.exec(result) ?? [];
    expect(Number(used)).toBeWithin(2_900_000, 3_200_000);
    expect(Number(free)).toBeGreaterThan(1e6);
  }, 60_000);

  test("whoever uses a folder is found behind links and folders that are mounted twice", async () => {
    const find = (called: string, folder: string, sources: string[]) =>
      asFunction("1", { kind: "find-users", path: folder, sources }, called);
    const sources = [
      "/srv/apps/films/config",
      "/srv/apps/films2",
      "/srv/link/films/config",
      "/srv/around/a b/x",
      "/srv/twice/films/deep",
      "/srv/apps/films/disk/inside",
      "/srv/other",
      "/srv/apps/films/gone/below",
      "/srv/up/films",
      "/srv/apps",
      "/var/run/docker.sock",
      "/srv/disk-link",
      "/srv/new\\\\040name/x",
    ];
    const { out } = await shell(`${find("job", "/srv/apps/films", sources)}
${find("linked", "/srv/link/films", sources)}
${find("twice", "/srv/twice/films", sources)}
${find("spaced", "/srv/new\\\\040name", sources)}
${find("circle", "/srv/apps/films", ["/srv/circle/x"])}
rm -rf /host; mkdir -p /host/srv/apps/films/config /host/srv/apps/films/deep /host/srv/apps/films/disk /host/srv/other /host/srv/twice /host/run "/host/srv/new\\\\040name" "/host/srv/far a"
touch /host/run/docker.sock; ln -s /run /host/var-run; mkdir /host/var; ln -s ../run /host/var/run
ln -s /srv/apps /host/srv/link; ln -s "far a" /host/srv/around; ln -s ../link/films "/host/srv/far a/a b"
ln -s ./other/../apps/ /host/srv/up; ln -s circle /host/srv/circle
mount --bind /host/srv/apps /host/srv/twice
mount -t tmpfs none /host/srv/apps/films/disk; mkdir /host/srv/apps/films/disk/inside; ln -s /srv/apps/films/disk/inside /host/srv/disk-link
for one in job linked twice spaced circle; do $one 0; echo "$?"; done
umount /host/srv/apps/films/disk /host/srv/twice`);
    expect(out.trim().split("\n")).toEqual([
      ...["snakeden in 0 2 3 4 5 7 8 11", "0"],
      ...["snakeden in 0 2 3 4 5 7 8 11", "0"],
      ...["snakeden in 0 2 3 4 7 8", "0"],
      ...["snakeden in 12", "0"],
      "20",
    ]);
  }, 60_000);

  test("the file with the passwords is deleted, and nothing else", async () => {
    const task: Task = {
      kind: "delete-env",
      path: "/etc/komodo/repos/a/home/films",
      ending: "home/films",
    };
    const { out } = await shell(`${asFunction("1", task)}
mkdir -p /copy/home/films /copy/home/other /folder
try() { rm -rf /copy/home/*/.env /outside; mkdir /outside; echo kept > /outside/x; mount --bind "/copy/home/\${2:-films}" /folder; touch /folder/compose.yaml; eval "$1"; job 0; echo "$? $(ls -A /folder | tr '\\n' ' ')$(cat /outside/x)"; umount /folder; }
try 'echo secret > /folder/.env; chown 7:7 /folder/.env; chmod 400 /folder/.env'
try ''
try 'ln -s /outside/x /folder/.env'
try 'mkdir /folder/.env'
try 'echo secret > /folder/.env' other`);
    expect(out.trim().split("\n")).toEqual([
      ...["snakeden deleted", "0 compose.yaml kept"],
      ...["snakeden deleted", "0 compose.yaml kept"],
      "20 .env compose.yaml kept",
      "21 .env compose.yaml kept",
      "20 .env compose.yaml kept",
    ]);
  }, 60_000);
});

function serviceImage(): string {
  const file = jobFile("1", { kind: "measure", path });
  return (JSON.parse(file) as { services: { job: { image: string } } }).services
    .job.image;
}
