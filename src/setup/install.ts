import { mkdir } from "node:fs/promises";
import { connect as connectTls } from "node:tls";
import { Problem } from "../core/drivers.ts";
import { parseGithub } from "../core/machine-list.ts";
import { tailscaleAddress } from "./checks.ts";
import {
  appliedFile,
  markRunning,
  up,
  updateMarker,
  upToDate,
  type Container,
} from "./compose.ts";
import { komodoOf, proxyOf } from "./existing.ts";
import { komodoSteps, serverName } from "./komodo.ts";
import {
  denFile,
  komodoFile,
  machinesFile,
  ownKomodo,
  ownProxy,
  peripheryFile,
  readmeFile,
  renovateFile,
  secretFiles,
  traefikFile,
  versions,
} from "./layout.ts";
import { readRepoFile, repoBranch, repoPlace, repoStep } from "./repo.ts";
import { newSecret, readSecrets, writeSecrets } from "./secrets.ts";
import { takeOverStep } from "./takeover.ts";
import {
  type Existing,
  type JoinAnswers,
  type KomodoPlace,
  machineFolder,
  type NewAnswers,
  type Part,
  type Setup,
  type Step,
} from "./types.ts";
import { updatePart } from "./update.ts";

type Found = { traefik?: Existing; komodo?: Existing };

/** Everything between a clean machine and a den that opens. */
export function newSteps(setup: Setup<NewAnswers>, found: Found): Step[] {
  const { answers, host } = setup;
  const machine = machineFolder(answers.machine);
  const { github } = repoPlace(answers.repo);
  const foreign = (part: Part) => found[part] && !found[part].ours;
  const own = (part: Part) => !foreign(part);

  const proxy = async () =>
    found.traefik ? proxyOf(found.traefik, host) : ownProxy;
  const komodo = async (): Promise<KomodoPlace> =>
    found.komodo
      ? komodoOf(found.komodo, host, own("traefik"))
      : // It joins the network of Traefik, whoever that belongs to.
        { ...ownKomodo("komodo-core-1"), network: (await proxy()).network };
  const files: Record<Part, string> = {
    traefik: `${machine}/traefik/compose.yaml`,
    komodo: `${machine}/komodo/compose.yaml`,
  };
  const den = `${machine}/snakeden/compose.yaml`;
  const machines = `${machine}/snakeden/machines.toml`;

  const parts = repoStep(
    setup,
    async (there) => ({
      "README.md": readmeFile,
      // Renovate reads only one of them, so another one would switch off what is there.
      ...(![...there].some((path) => renovateFiles.test(path)) && {
        "renovate.json": renovateFile,
      }),
      ...(own("traefik") && {
        [files.traefik]: traefikFile(setup, listenAddress(answers)),
      }),
      ...(own("komodo") && {
        [files.komodo]: komodoFile(setup, await proxy()),
      }),
    }),
    `Set up ${answers.machine}`,
  );
  const denFiles = repoStep(
    setup,
    async () => ({
      [den]: denFile(setup, await proxy(), await komodo()),
      [machines]: machinesFile(
        answers,
        // Komodo can only be asked once setup has a key. Until then only the name of the file counts.
        !found.komodo
          ? answers.machine
          : await serverName(setup, komodo).catch(() => answers.machine),
        github,
      ),
    }),
    `Add SnakeDen to ${answers.machine}`,
  );

  const [adminKey, server, ...rest] = komodoSteps(setup, komodo, {
    file: den,
    // Only while planning is there no copy yet that could tell.
    branch: () => repoBranch(setup).catch(() => "main"),
  });
  return [
    madeSecrets(setup, own("komodo") ? files.komodo : undefined),
    ...(answers.takeOver
      ? (["traefik", "komodo"] as const)
          .filter(foreign)
          .map((part) => takeOverStep(setup, found[part]!, files[part]))
      : []),
    { ...parts, id: "repo", title: "Set up the config repo" },
    ...(own("traefik") ? [answersFit(setup, files.traefik, parts)] : []),
    ...(own("traefik") && answers.listen === "tailscale"
      ? [bindEarly(setup, files.traefik)]
      : []),
    ...(own("traefik")
      ? [startPart(setup, "traefik", files.traefik, "Start Traefik")]
      : []),
    ...(own("komodo")
      ? [startPart(setup, "komodo", files.komodo, "Start Komodo")]
      : []),
    adminKey!,
    server!,
    { ...denFiles, id: "repo-den", title: "Add SnakeDen to the config repo" },
    denSecrets(setup, machines),
    ...rest,
    openDen(setup, async () => ({
      container: found.traefik?.services[0]!.container ?? "traefik-traefik-1",
      network: (await proxy()).network,
      own: own("traefik"),
    })),
  ];
}

export const renovateFiles =
  /^((\.github|\.gitlab)\/)?renovate\.json5?$|^\.renovaterc(\.json5?)?$/;

/** The files in the config repo win over the answers, so a new answer alone would do nothing. */
export function answersFit(
  setup: Setup<NewAnswers>,
  path: string,
  repo: Step,
): Step {
  const { answers } = setup;
  async function mistake(): Promise<string | undefined> {
    const file = await readRepoFile(setup, path);
    // Traefik was taken over, or isn't in the config repo yet.
    if (!file?.includes(secretFiles.traefik)) return undefined;
    const domain = /tls\.domains\[0\]\.main=([^"'\s]+)/.exec(file)?.[1];
    if (domain && domain !== answers.domain) {
      return `${path} in the config repo is for ${domain}, and SNAKEDEN_DOMAIN is ${answers.domain}. Change the domain in the files there, or set SNAKEDEN_DOMAIN to ${domain}.`;
    }
    const address = listenAddress(answers);
    const port = /["']?(?:([\d.]+):)?443:443["']?/.exec(file);
    if (port && port[1] !== address) {
      const now = port[1] ? `only at ${port[1]}` : "at every address";
      return `${path} in the config repo lets Traefik listen ${now}, and SNAKEDEN_LISTEN is ${answers.listen}. Change "ports" there to ${address ? `${address}:80:80 and ${address}:443:443` : "80:80 and 443:443"}, or set SNAKEDEN_LISTEN back.`;
    }
    return undefined;
  }
  return {
    id: "answers-fit",
    title: "Compare the answers with the config repo",
    needed: async () => {
      const text = await mistake();
      if (!text) return [];
      // The newest files may be different already.
      if ((await repo.needed()).length > 0) {
        return [
          "Make sure that the config repo has the same domain and address",
        ];
      }
      throw new Problem(text);
    },
    apply: async () => {},
  };
}

/** Only Periphery, which connects to the Komodo on another machine. */
export function joinSteps(setup: Setup<JoinAnswers>): Step[] {
  const { answers } = setup;
  const machine = machineFolder(answers.machine);
  const file = `${machine}/komodo/compose.yaml`;
  const start = startPart(setup, "komodo", file, "Start Komodo's Periphery");
  return [
    repoStep(
      setup,
      async (there) => {
        // The files that are there win, so this machine would start the Komodo of the other one.
        if (there.has(`${machine}/snakeden/compose.yaml`)) {
          throw new Problem(
            `The folder ${machine} in the config repo belongs to the machine with SnakeDen. Set SNAKEDEN_MACHINE to another name for this machine.`,
          );
        }
        return {
          [file]: peripheryFile(setup, await versionOf(answers.komodoUrl)),
        };
      },
      `Add ${answers.machine}`,
    ),
    {
      ...start,
      needed: async () => {
        const starting = await start.needed();
        return starting.length > 0 || !(await peripheryProblem(setup))
          ? starting
          : [`Connect to the Komodo at ${answers.komodoUrl}`];
      },
      apply: async () => {
        // Since 2.4, Periphery is healthy only once Komodo let it in, but only its log says why not.
        const failure = await start.apply().then(
          () => undefined,
          (error: unknown) => error,
        );
        // It tries every few seconds and complains about the first failure.
        if (!failure) await Bun.sleep(12_000);
        const complaint = await peripheryProblem(setup);
        if (complaint) {
          throw new Problem(
            `${refusal(complaint, answers.komodoUrl)} Periphery says: ${complaint}`,
          );
        }
        if (failure) throw failure;
      },
    },
  ];
}

export async function versionOf(komodoUrl: string): Promise<string> {
  const url = `${komodoUrl.replace(/\/+$/, "").replace(/^ws/, "http")}/version`;
  const answer = await fetch(url, { signal: AbortSignal.timeout(15_000) })
    .then((response) => (response.ok ? response.text() : ""))
    .catch(() => "");
  const version = answer.trim().replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Problem(
      `Komodo doesn't answer at ${komodoUrl}. Check SNAKEDEN_KOMODO_URL and that this machine can reach it.`,
    );
  }
  return version;
}

/** Its log is the only place that says whether Komodo let it in. The last word counts. */
export async function peripheryProblem({
  host,
}: Setup<JoinAnswers>): Promise<string | undefined> {
  const { out, error } = await host.run([
    ...["docker", "logs", "--tail", "500", "komodo-periphery-1"],
  ]);
  // It warns about much that has nothing to do with Komodo, such as the address of the machine.
  const last = plainLines(out + error)
    .filter(
      (line) =>
        isConnected.test(line) ||
        /\b(WARN|ERROR)\b.*(login|websocket|onboard)/i.test(line),
    )
    .at(-1);
  return last && !isConnected.test(last) ? last : undefined;
}

function refusal(complaint: string, komodoUrl: string): string {
  if (/validate Core public key/i.test(complaint)) {
    return "This machine belonged to another Komodo before. To let it join a new one, remove the files in /etc/komodo/keys whose names start with core.";
  }
  return /websocket/i.test(complaint)
    ? `Periphery can't connect to the Komodo at ${komodoUrl}. Check that containers on this machine can reach it.`
    : "Komodo didn't let this machine in. Check the onboarding key in Komodo.";
}

const isConnected = /Logged in to Komodo Core|onboarding flow .* successful/i;

/** The secrets that nobody has to know. */
function madeSecrets(setup: Setup<NewAnswers>, komodoPath?: string): Step {
  const { folder, host } = setup;
  /** A Komodo that was taken over has its secrets elsewhere. */
  async function needsKomodo() {
    if (!komodoPath) return false;
    const file =
      (await readRepoFile(setup, komodoPath)) ??
      (await Bun.file(appliedFile(folder, "komodo"))
        .text()
        .catch(() => undefined));
    return file === undefined || file.includes(secretFiles.komodo);
  }
  async function missing() {
    const ownsKomodo = await needsKomodo();
    const [komodo, database, den] = await Promise.all(
      [secretFiles.komodo, secretFiles.database, secretFiles.den].map((file) =>
        readSecrets(folder, file),
      ),
    );
    const files: Record<string, Record<string, string>> = {};
    if (
      ownsKomodo &&
      !(
        database!.MONGO_INITDB_ROOT_PASSWORD && komodo!.KOMODO_DATABASE_PASSWORD
      )
    ) {
      const { code } = await host.run([
        "docker",
        "volume",
        "inspect",
        "komodo_mongo-data",
      ]);
      if (code === 0) {
        throw new Problem(
          `Komodo's database is on this machine, but its password is missing. Put ${folder}/secrets back from a backup, or remove the volume komodo_mongo-data to start with an empty Komodo.`,
        );
      }
    }
    if (ownsKomodo) {
      const password =
        database!.MONGO_INITDB_ROOT_PASSWORD ??
        komodo!.KOMODO_DATABASE_PASSWORD ??
        newSecret();
      files[secretFiles.database] = added(database!, {
        MONGO_INITDB_ROOT_USERNAME: "komodo",
        MONGO_INITDB_ROOT_PASSWORD: password,
      });
      files[secretFiles.komodo] = added(komodo!, {
        KOMODO_DATABASE_USERNAME: "komodo",
        KOMODO_DATABASE_PASSWORD: password,
        KOMODO_INIT_ADMIN_PASSWORD: newSecret(),
        KOMODO_JWT_SECRET: newSecret(),
        KOMODO_WEBHOOK_SECRET: newSecret(),
      });
    }
    files[secretFiles.den] = added(den!, {
      DEN_PASSWORD: newPassword(),
      DEN_SESSION_KEY: newSecret(),
    });
    return Object.entries(files).filter(
      ([, values]) => Object.keys(values).length > 0,
    );
  }
  return {
    id: "secrets",
    title: "Make passwords and keys",
    needed: async () =>
      (await missing()).map(
        ([file]) => `Write new secrets to ${folder}/${file}`,
      ),
    apply: async () => {
      for (const [file, values] of await missing()) {
        await writeSecrets(folder, file, values);
      }
    },
  };
}

/** The values whose names aren't there yet. */
function added(
  there: Record<string, string>,
  wanted: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(wanted).filter(([name]) => !there[name]),
  );
}

/** Someone types it on a phone, so it has no letters that look alike. */
function newPassword(): string {
  const letters = "abcdefghjkmnpqrstuvwxyz23456789";
  const pick = () => {
    // The highest bytes would make the first letters more likely.
    for (;;) {
      const [byte] = crypto.getRandomValues(new Uint8Array(1));
      if (byte! < letters.length * 8) return letters[byte! % letters.length]!;
    }
  };
  return Array.from({ length: 5 }, () =>
    Array.from({ length: 4 }, pick).join(""),
  ).join("-");
}

/** The den refuses to start with a GitHub token that its machine list doesn't mention, or without one that it does. */
function denSecrets(setup: Setup<NewAnswers>, machines: string): Step {
  const { folder, answers } = setup;
  const wantsToken = async () => {
    const list = await readRepoFile(setup, machines);
    return list === undefined
      ? repoPlace(answers.repo).github !== undefined
      : parseGithub(list) !== undefined;
  };
  return {
    id: "den-secrets",
    title: "Give SnakeDen the token of the config repo",
    needed: async () => {
      const { GITHUB_TOKEN } = await readSecrets(folder, secretFiles.den);
      return (await wantsToken()) && GITHUB_TOKEN !== answers.repoToken
        ? [`Write the token to ${folder}/${secretFiles.den}`]
        : [];
    },
    apply: () =>
      writeSecrets(folder, secretFiles.den, {
        GITHUB_TOKEN: answers.repoToken,
      }),
  };
}

function listenAddress({ listen }: NewAnswers): string | undefined {
  if (listen === "everyone") return undefined;
  const address = tailscaleAddress();
  if (address) return address;
  throw new Problem(
    "Tailscale isn't running on this machine. Start it with: sudo tailscale up",
  );
}

/** Docker starts before Tailscale has its address, and gives up on a port of an address that isn't there. */
function bindEarly(setup: Setup<NewAnswers>, path: string): Step {
  const { host, answers } = setup;
  const setting = "net.ipv4.ip_nonlocal_bind";
  const file = "/etc/sysctl.d/90-snakeden.conf";
  const onMachine = (script: string) =>
    host.run([
      ..."docker run --rm --privileged --network host --entrypoint sh".split(
        " ",
      ),
      ...["-v", "/etc/sysctl.d:/etc/sysctl.d"],
      `traefik:${versions.traefik}`,
      "-c",
      script,
    ]);
  const isSet = async () => {
    const now = Bun.file("/proc/sys/net/ipv4/ip_nonlocal_bind");
    return (await now.exists()) && (await now.text()).trim() === "1";
  };
  /** A Traefik that was taken over may listen elsewhere. */
  const listensThere = async () => {
    const file = await readRepoFile(setup, path);
    return file === undefined || file.includes(`${listenAddress(answers)}:443`);
  };
  return {
    id: "bind-early",
    title: "Let Traefik start before Tailscale",
    needed: async () =>
      (await isSet()) || !(await listensThere())
        ? []
        : [`Set ${setting} to 1 in ${file}`],
    apply: async () => {
      const { code, error } = await onMachine(
        `echo '${setting} = 1' > ${file} && echo 1 > /proc/sys/net/ipv4/ip_nonlocal_bind`,
      );
      if (code !== 0) {
        throw new Problem(`${setting} couldn't be set: ${error.trim()}`);
      }
    },
  };
}

export function startPart(
  setup: Setup<NewAnswers> | Setup<JoinAnswers>,
  part: Part,
  file: string,
  title: string,
): Step {
  const { folder, host, say } = setup;
  const path = `${folder}/repo/${file}`;
  const name = part === "traefik" ? "Traefik" : "Komodo";
  const isInterrupted = () => Bun.file(updateMarker(folder, part)).exists();
  return {
    id: part,
    title,
    needed: async () => {
      if (await isInterrupted()) {
        return [`Finish the interrupted update of ${name}`];
      }
      if (!(await Bun.file(path).exists()))
        return [`Use ${file} from the config repo`];
      if (!(await upToDate(host, path)))
        return [`Use ${file} from the config repo`];
      // An update refuses to start without it.
      return (await Bun.file(appliedFile(folder, part)).exists())
        ? []
        : [`Remember what ${name} was started with`];
    },
    apply: async () => {
      if (await isInterrupted()) {
        await updatePart(part, { folder, host, say, file: path });
      }
      // Docker would make it for Komodo's own backups, but open to everyone.
      await mkdir(`${folder}/backups`, { recursive: true, mode: 0o700 });
      if (!(await upToDate(host, path))) await up(host, path);
      await markRunning(host, folder, part, path);
    },
  };
}

const noCertificate = "Traefik has no certificate for it.";

/** Looks at the den the way a browser does, but through Traefik's address inside Docker, whatever the DNS says. */
function openDen(
  setup: Setup<NewAnswers>,
  traefik: () => Promise<{ container: string; network: string; own: boolean }>,
): Step {
  const { answers, host } = setup;
  const name = `den.${answers.domain}`;
  async function problem(): Promise<string | undefined> {
    const { container, network } = await traefik();
    const { code, out } = await host.run([
      "docker",
      "inspect",
      "--format",
      "{{json .}}",
      container,
    ]);
    if (code !== 0) return "Traefik isn't running.";
    const { NetworkSettings, HostConfig } = JSON.parse(out) as Container;
    const onHost = HostConfig.NetworkMode === "host";
    const address = onHost
      ? "127.0.0.1"
      : NetworkSettings.Networks?.[network]?.IPAddress;
    if (!address) return "Traefik isn't running.";
    // Inside its container it can be another one, such as 8443.
    const published = Object.entries(HostConfig.PortBindings ?? {}).find(
      ([, bindings]) => bindings?.some(({ HostPort }) => HostPort === "443"),
    );
    return open(
      { address, port: Number.parseInt(published?.[0] ?? "443") },
      name,
      answers.certificates.acmeServer !== undefined,
    );
  }
  return {
    id: "open",
    title: `Open https://${name}`,
    needed: async () =>
      (await problem())
        ? ["Wait until it opens with a certificate, for up to 5 minutes"]
        : [],
    apply: async () => {
      const start = Date.now();
      const end = start + 5 * 60_000;
      let last: string | undefined;
      let restarted = false;
      while ((last = await problem())) {
        // Traefik asks for a certificate only once, so it wouldn't notice a corrected token.
        if (
          !restarted &&
          last === noCertificate &&
          Date.now() > start + 60_000
        ) {
          restarted = true;
          const { container, own } = await traefik();
          if (own) await host.run(["docker", "restart", container]);
        }
        if (Date.now() > end) {
          throw new Problem(
            `https://${name} doesn't work yet. ${last}${await certificateError(host, (await traefik()).container)}`,
          );
        }
        await Bun.sleep(3000);
      }
    },
  };
}

function open(
  { address, port }: { address: string; port: number },
  name: string,
  ownAuthority: boolean,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const socket = connectTls(
      { host: address, port, servername: name, rejectUnauthorized: false },
      () => {
        const names = socket.getPeerCertificate().subjectaltname ?? "";
        const [, ...parents] = name.split(".");
        const covers = names
          .split(/,\s*/)
          .some((entry) =>
            [`DNS:${name}`, `DNS:*.${parents.join(".")}`].includes(entry),
          );
        if (!covers || (!socket.authorized && !ownAuthority)) {
          return finish(noCertificate);
        }
        socket.write(
          `GET /api/health HTTP/1.1\r\nHost: ${name}\r\nConnection: close\r\n\r\n`,
        );
      },
    );
    let answer = "";
    const finish = (problem?: string) => {
      socket.destroy();
      resolve(problem);
    };
    socket.setTimeout(10_000, () => finish("Traefik doesn't answer."));
    socket.on("data", (data) => (answer += data));
    socket.on("end", () =>
      finish(
        /^HTTP\/1\.1 200 /.test(answer)
          ? undefined
          : "Traefik can't reach SnakeDen.",
      ),
    );
    socket.on("error", () => finish("Traefik doesn't answer."));
  });
}

async function certificateError(
  host: Setup["host"],
  container: string,
): Promise<string> {
  const { out, error } = await host.run([
    "docker",
    "logs",
    "--tail",
    "300",
    container,
  ]);
  const line = plainLines(out + error)
    .filter((entry) => /acme|certificate/i.test(entry) && /ERR/.test(entry))
    .at(-1);
  return line ? ` Traefik says: ${line.slice(0, 500)}` : "";
}

const plainLines = (text: string) =>
  Bun.stripANSI(text)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
