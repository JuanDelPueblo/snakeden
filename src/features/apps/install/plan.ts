import { getPublicSuffix } from "tldts";
import { stringify } from "yaml";
import {
  type App,
  composeFile,
  isFreeName,
  readApp,
  secretsExample,
  secretsFile,
  settingsFile,
  traefikFile,
} from "../../../config/app.ts";
import {
  checkRepo,
  machineFile,
  type MachineFolder,
  readRepo,
} from "../../../config/check-repo.ts";
import { readCompose, sharedNamesOf } from "../../../config/compose.ts";
import {
  asData,
  asList,
  type Data,
  isData,
  readYaml,
} from "../../../config/data.ts";
import { type Files, isName } from "../../../config/files.ts";
import { identify } from "../../../config/identity.ts";
import { portText } from "../../../config/ports.ts";
import { readSopsRules, recipientsFor } from "../../../config/sops.ts";
import {
  accessOf,
  canAskForLogin,
  withAccess,
} from "../../../config/access.ts";
import { readAppSettings } from "../../../config/app-settings.ts";
import {
  accessContext,
  isTraefik,
  loginOf,
  reachOf,
} from "../../../config/services.ts";
import { isPrivateAddress } from "../../../config/private-address.ts";
import { whyTooClose } from "../../../core/below-den.ts";
import type { Dens } from "../../../core/types.ts";
import { exposeOwn } from "./expose.ts";
import {
  type AnswerMistake,
  type Change,
  folderFor,
  type InstallPlan,
  type InstallRequest,
  type InstallSite,
} from "./shared.ts";
import { holds, isWeak, seemsToHavePassword } from "./own-secrets.ts";
import {
  addressOf,
  checkAnswers,
  fillTemplate,
  fillTexts,
  isFolderInstead,
  passwordName,
  type Secret,
  type Template,
} from "./template.ts";
import { renameService } from "./yaml-text.ts";

/** What a plan depends on besides the request. */
export type Surroundings = {
  machine: { id: string; name: string };
  /** The config repo. Files that don't matter here can be empty. */
  repo: Files;
  /** The pools that the machine has now, as far as it says. */
  pools: string[];
  /** Folders of apps on the machine that Git doesn't have. */
  others: string[];
  /** Whether Git doesn't have the key of the machine. */
  isKeyMissing: boolean;
  dens: Dens;
};

export type Planned = {
  plan: InstallPlan;
  /** Without the secrets. By their path in the folder of the app. */
  files: Map<string, string>;
  /** With the values that a person has typed. */
  secrets: Secret[];
};

const isHost = (host: string) =>
  host.length <= 253 &&
  /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(host);

/** Whether everybody can get names below it, as with "com" and "duckdns.org". No login may count for those. */
const isPublicSuffix = (domain: string) =>
  !domain.includes(".") ||
  getPublicSuffix(domain, { allowPrivateDomains: true }) === domain;

const hostsOf = (apps: App[]) => [
  ...new Set(
    apps.flatMap(({ traefik }) =>
      (traefik?.routers ?? [])
        .filter(({ protocol }) => protocol === "http")
        .flatMap(({ hosts }) => hosts),
    ),
  ),
];

/** What the form has to know about a machine before anything is typed. */
export function siteOf({
  machine,
  repo,
  pools,
  others,
  isKeyMissing,
}: Surroundings): InstallSite {
  const { machines } = readRepo(repo);
  const own = machines.find(({ id }) => id === machine.id);
  const hosts = hostsOf(machines.flatMap(({ apps }) => apps));
  const login = own && loginOf(own.apps);
  const address = own?.machine.network?.address;
  const ownHosts = own ? hostsOf(own.apps) : [];
  const domain = mostCommon(
    (ownHosts.length > 0 ? ownHosts : hosts).flatMap((host) => {
      const rest = host.slice(host.indexOf(".") + 1);
      return rest.includes(".") ? [rest] : [];
    }),
  );
  return {
    ...(!own && {
      problem: `Git has no folder for ${machine.name} yet. ${
        isKeyMissing
          ? `Open the page of ${machine.name} and save its key in Git, which adds the folder too.`
          : `Add an empty file ${machine.id}/${machineFile} to the repository first.`
      }`,
    }),
    ...(own &&
      !own.apps.some(isTraefik) && {
        warning: `${machine.name} has no Traefik yet, so an address doesn't lead to its apps. Install Traefik there first.`,
      }),
    taken: takenIn(repo, machine.id, others),
    hosts,
    ...(domain && { domain }),
    pools: [...new Set([...pools, ...(own?.machine.pools ?? [])])],
    ...(login?.domain && {
      login: { name: login.name, domain: login.domain },
    }),
    ...(own && { reach: reachOf(own) }),
    ...(address &&
      isPrivateAddress(address) && { lan: address.split("/")[0]! }),
  };
}

const takenIn = (repo: Files, machine: string, others: string[]) => [
  ...new Set([
    ...others,
    ...[...repo.keys()].flatMap((path) => {
      const [folder, name, rest] = path.split("/");
      return folder === machine && name && rest !== undefined ? [name] : [];
    }),
  ]),
];

function mostCommon(all: string[]): string | undefined {
  const counts = Map.groupBy(all, (one) => one);
  const [first] = [...counts].sort(([, a], [, b]) => b.length - a.length);
  return first?.[0];
}

/** Everything that an install would write, or what is wrong with the answers. */
export function planInstall(
  template: Template,
  request: InstallRequest,
  surroundings: Surroundings,
  own: { changes?: Change[]; warnings?: string[] } = {},
): Planned | { mistakes: AnswerMistake[] } {
  const { machine, repo, dens } = surroundings;
  const site = siteOf(surroundings);
  if (site.problem) {
    return { mistakes: [{ field: "machine", text: site.problem }] };
  }
  const isOwn = request.template === undefined;
  const opens = isOwn ? request.opens : template.opens;
  const name = request.name.trim();
  const id = folderFor(name);
  const mistakes: AnswerMistake[] = [];
  const wrong = (field: string, text: string) => mistakes.push({ field, text });

  if (!isName(id) || name.length > 60 || /\p{Cc}/u.test(name)) {
    wrong("name", "Give the app a name with letters or digits.");
  } else if (site.taken.includes(id)) {
    wrong("name", `${machine.name} already has an app with this name.`);
  }
  const host = (request.address ?? "").trim().toLowerCase();
  if (opens && !isHost(host)) {
    wrong(
      "address",
      `Write an address such as ${id || "films"}.${site.domain ?? "example.com"}.`,
    );
  } else if (opens && site.hosts.includes(host)) {
    wrong("address", "Another app already has this address.");
  }
  const tooClose = opens && whyTooClose(dens, [host]);
  if (tooClose) wrong("address", tooClose);
  const address = addressOf(host);
  const isBelowDomain =
    !isPublicSuffix(address.domain) ||
    !JSON.stringify(template).includes("{{domain}}");
  if (opens && isHost(host) && !isBelowDomain) {
    wrong(
      "address",
      `${template.name} needs a name in front of your domain, such as ${id || "login"}.${host}.`,
    );
  }
  const { provides } = readAppSettings(template.settings, () => {});
  const isLogin = provides?.kind === "login";
  if (opens && !isLogin && !request.access && site.reach !== "tailscale") {
    wrong("access", "Choose who can open it.");
  }
  mistakes.push(...checkAnswers(template, request.answers, site.pools));
  const isKnown = readCompose(template.compose);
  const services =
    "compose" in isKnown ? isKnown.compose.services.map((one) => one.name) : [];
  if (isOwn && opens) {
    if (!services.includes(opens.service)) {
      wrong("opens", "Choose a service of the file.");
    }
    if (!Number.isInteger(opens.port) || opens.port < 1 || opens.port > 65535) {
      wrong("opens", "Write the port on which it listens, up to 65535.");
    }
  }
  if (mistakes.length > 0) return { mistakes };

  const { machines } = readRepo(repo);
  const neighbours = machines.find((one) => one.id === machine.id)!;
  const url = opens && address.url;
  let compose = fillTemplate(
    template,
    request.answers,
    isOwn ? undefined : address,
  );
  const changes = [...(own.changes ?? [])];
  let isInHostNetwork = false;
  if (isOwn) {
    const exposed = exposeOwn(compose, { name, opens });
    ({ compose, isInHostNetwork } = exposed);
    changes.push(...exposed.changes);
    for (const [path, id] of Object.entries(template.files)) {
      const question = template.questions.find((one) => one.id === id)!;
      changes.push(
        isFolderInstead(question, request.answers)
          ? {
              what: `${question.orFolder} is an empty folder in the data of the app.`,
              why: "You chose that it's a folder and not a file.",
            }
          : {
              what: `The file ${path.split("/").at(-1)} is in Git next to the Compose file.`,
              why: "The app can only read it. Change it in the settings of the app.",
            },
      );
    }
  }
  const isOpened = opens !== undefined && !isInHostNetwork;
  let service = opens?.service ?? "";
  let renamedFrom: string | undefined;
  if (isOpened && isNameTaken(neighbours.apps, service)) {
    const before = service;
    renamedFrom = before;
    service = services.includes(id) ? `${id}-web` : id;
    compose = renameService(compose, before, service);
    if (isOwn) {
      changes.push({
        what: `The service ${before} is called ${service}.`,
        why: `Another app on ${machine.name} has a service with that name, and Traefik couldn't tell them apart.`,
      });
    }
  }

  const made: ReturnType<typeof addressFile> | undefined = isOpened
    ? addressFile(neighbours, { id, host, service, port: opens.port })
    : undefined;
  const { warning } = made ?? {};
  let { traefik } = made ?? {};
  if (traefik && template.middlewares) {
    const own = template.middlewares.replace(/^http:\n/, "");
    traefik += own.replaceAll(`//${renamedFrom}:`, `//${service}:`);
  }
  const access =
    isLogin || !isOpened ? undefined : (request.access ?? "everyone");
  if (traefik && access) {
    const context = accessContext(neighbours, id);
    if (access === "login" && !canAskForLogin(traefik, context)) {
      const { login } = site;
      wrong(
        "access",
        login
          ? `${login.name} can only ask for a login at addresses that end with ${login.domain}.`
          : `No app on ${machine.name} can ask for a login. Install Authelia first.`,
      );
      return { mistakes };
    }
    const written = withAccess(traefik, access, context);
    if (written === undefined || accessOf(written, context) !== access) {
      wrong(
        "access",
        "Only traefik.yaml can set that. Choose Everyone, and change traefik.yaml in the settings of the app right after the install.",
      );
      return { mistakes };
    }
    traefik = written;
  }
  const hostPorts = isInHostNetwork && opens ? [`${opens.port}/tcp`] : [];
  const { shown, listed } = portsIn(compose);
  const ports = [...new Set([...shown, ...hostPorts])];
  const inSettings = [...new Set([...listed, ...hostPorts])];
  const { folders, needs } = foldersIn(compose);
  const updatesItself = request.updatesItself;
  const settings = [
    `updates = "${updatesItself ? "auto" : "ask"}"`,
    ...(nameIn(compose, id) === name ? [] : [`name = ${JSON.stringify(name)}`]),
    ...(needs.length > 0 ? [`needs = ${listText(needs)}`] : []),
    ...(inSettings.length > 0 ? [`ports = ${listText(inSettings)}`] : []),
  ];
  const files = new Map([
    [composeFile, compose],
    [settingsFile, `${settings.join("\n")}\n${template.settings}`],
    ...(traefik ? [[traefikFile, traefik] as const] : []),
    ...fillTexts(template, address),
    ...Object.entries(template.files).flatMap(([path, id]) => {
      const question = template.questions.find((one) => one.id === id)!;
      return isFolderInstead(question, request.answers)
        ? []
        : [[path, request.answers[id] ?? ""] as const];
    }),
  ]);
  const secrets = [
    ...template.secrets,
    ...template.questions
      .filter(
        ({ kind, id: question, canBeEmpty }) =>
          kind === "password" && !(canBeEmpty && !request.answers[question]),
      )
      .map((question) => ({
        ...{ name: passwordName(question.id), length: 0 },
        value: request.answers[question.id]!,
        ...(question.hash && { hash: question.hash }),
      })),
  ];
  for (const { name: secret, value } of secrets) {
    if (!isFreeName(secret)) {
      wrong(
        "compose",
        `Docker uses the name ${secret} itself. Rename it in the file.`,
      );
    }
    if (value && /[\r\n\0]/.test(value)) {
      wrong(
        "compose",
        `The value of ${secret} has several lines, which doesn't work here.`,
      );
    }
  }
  if (secrets.length > 20) {
    wrong(
      "compose",
      "This app has more than 20 passwords, which is too many to install it here.",
    );
  }
  if (secrets.length > 0 && !hasKey(surroundings)) {
    wrong(
      "machine",
      `Git doesn't have the key of ${machine.name} yet, so nobody could encrypt the passwords of this app. Open the page of ${machine.name} and save its key first.`,
    );
  }
  if (mistakes.length > 0) return { mistakes };
  if (isOwn) mistakes.push(...findReadable(files, secrets));
  if (mistakes.length > 0) return { mistakes };
  mistakes.push(...problemsWith(files, secrets, id, surroundings));
  if (mistakes.length > 0) return { mistakes };

  const known = {
    ...{ appId: `${machine.id}/${id}`, name },
    ...(url && isOpened && { url }),
    ...(access && { access }),
    ...{ folders, ports, updatesItself, changes },
    secrets: secrets.map((one) => one.name),
    warnings: [
      ...(own.warnings ?? []),
      ...Object.keys(template.files).flatMap((path) =>
        seemsToHavePassword(files.get(path) ?? "")
          ? [
              `The file ${path.split("/").at(-1)} may have a password in it, and everybody who can open the repository could read it there.`,
            ]
          : [],
      ),
      ...(isOpened && site.warning ? [site.warning] : []),
      ...(warning ? [warning] : []),
      ...(isInHostNetwork
        ? [
            `${opens?.service ?? "The app"} uses the network of the machine itself, so it can reach everything there and has no address of its own.`,
          ]
        : []),
    ],
    files: [...files].map(([path, text]) => ({
      ...{ path: `${machine.id}/${id}/${path}`, text },
    })),
  };
  const hash = new Bun.CryptoHasher("sha256").update(JSON.stringify(known));
  return {
    plan: { id: hash.digest("hex").slice(0, 32), ...known },
    ...{ files, secrets },
  };
}

/** The last look before anything gets into Git: no password may still be in one of the files. */
function findReadable(
  files: Map<string, string>,
  secrets: Secret[],
): AnswerMistake[] {
  return secrets.flatMap(({ name, value = "" }) => {
    // A word such as "immich" is also in the file for other reasons.
    if (isWeak(value)) return [];
    for (const [path, text] of files) {
      const line = text.split("\n").findIndex((one) => holds(one, value));
      if (line < 0) continue;
      const file = path.split("/").at(-1);
      return [
        {
          field: "compose",
          text: `The value of ${name} is also in line ${line + 1} of ${file}, as SnakeDen would write it. Everybody who can open the repository could read it there. Take it out, or choose another password.`,
        },
      ];
    }
    return [];
  });
}

/** What the labels in the file call the app. */
const nameIn = (compose: string, id: string) =>
  identify(readApp(`any/${id}`, new Map([[composeFile, compose]])).app).name;

const listText = (all: string[]) =>
  `[${all.map((one) => JSON.stringify(one)).join(", ")}]`;

const isNameTaken = (apps: App[], service: string) =>
  apps.some(
    ({ compose }) =>
      compose?.services.some((one) =>
        sharedNamesOf(compose, one).includes(service),
      ) ?? false,
  );

function hasKey({ machine, repo, isKeyMissing }: Surroundings): boolean {
  const read = readSopsRules(repo.get(".sops.yaml") ?? "");
  if (isKeyMissing || "mistake" in read) return false;
  const file = `${machine.id}/any-app/${secretsFile}`;
  return (recipientsFor(read.rules, file) ?? []).length > 0;
}

/** The ports that the machine opens, for people and as app.toml has them. */
function portsIn(compose: string): { shown: string[]; listed: string[] } {
  const read = readCompose(compose);
  if ("mistake" in read) return { shown: [], listed: [] };
  const open = read.compose.services
    .flatMap(({ ports }) => ports)
    .filter(
      ({ address = "" }) => !address.startsWith("127.") && address !== "::1",
    );
  return {
    shown: open.map(({ container, published }) =>
      portText({ ...container, ...published }),
    ),
    // The firewall sees the port in the container.
    listed: open.map(({ container }) => portText(container)),
  };
}

function foldersIn(compose: string): { folders: string[]; needs: string[] } {
  const read = readCompose(compose);
  if ("mistake" in read) return { folders: [], needs: [] };
  const folders = read.compose.services
    .flatMap(({ mounts }) => mounts)
    .flatMap(({ source = "" }) => (source.startsWith("/mnt/") ? [source] : []));
  const pools = folders.map((path) => path.split("/").slice(0, 3).join("/"));
  return { folders: [...new Set(folders)], needs: [...new Set(pools)] };
}

/** The address of the app, in the way in which the other apps of the machine have theirs. */
function addressFile(
  { apps }: MachineFolder,
  app: { id: string; host: string; service: string; port: number },
): { traefik: string; warning?: string } {
  const routers = apps.flatMap(({ files }) => {
    const yaml = readYaml(files.get(traefikFile) ?? "");
    const http = "data" in yaml ? asData(yaml.data.http) : {};
    return Object.values(asData(http.routers)).filter(
      (one): one is Data =>
        isData(one) && /Host\(/i.test(String(one.rule ?? "")),
    );
  });
  const usual = mostCommon(
    routers.map(({ entryPoints, tls }) => JSON.stringify({ entryPoints, tls })),
  );
  const { entryPoints, tls } = JSON.parse(usual ?? "{}") as Data;
  const taken = new Set(
    apps.flatMap(({ traefik }) =>
      [...(traefik?.routers ?? []), ...(traefik?.services ?? [])].map(
        ({ name }) => name,
      ),
    ),
  );
  let name = app.id;
  for (let i = 2; taken.has(name); i++) name = `${app.id}-${i}`;
  const traefik = stringify({
    http: {
      routers: {
        [name]: {
          rule: `Host(\`${app.host}\`)`,
          ...(entryPoints !== undefined && { entryPoints }),
          service: name,
          ...(tls !== undefined && { tls }),
        },
      },
      services: {
        [name]: {
          loadBalancer: {
            servers: [{ url: `http://${app.service}:${app.port}` }],
          },
        },
      },
    },
  });
  // Something like a login in front of all apps would be missed.
  const ofLogin = loginOf(apps)?.middleware;
  const middlewares = routers.map(({ middlewares: list }) =>
    asList(list)
      .map(String)
      // Who can open the app is a question of its own.
      .filter((one) => one.replace(/@file$/, "") !== ofLogin),
  );
  const shared =
    middlewares.length > 1
      ? middlewares[0]!.filter((one) =>
          middlewares.every((list) => list.includes(one)),
        )
      : [];
  return {
    traefik,
    ...(shared.length > 0 && {
      warning: `All other apps on this machine use ${shared.join(", ")} of Traefik, but not every app works with it, so this one doesn't. To use it, add it to traefik.yaml in the settings of the app.`,
    }),
  };
}

/** What the checks of the config repo say about the new app, and about it next to the others. */
function problemsWith(
  files: Map<string, string>,
  secrets: Secret[],
  id: string,
  { machine, repo }: Surroundings,
): AnswerMistake[] {
  const options = { secretsCanWait: true };
  const keyOf = ({ file, text }: { file: string; text: string }) =>
    `${file} ${text}`;
  const before = new Set(checkRepo(repo, options).map(keyOf));
  const folder = `${machine.id}/${id}`;
  const after = new Map([
    ...repo,
    ...[...files].map(([path, text]) => [`${folder}/${path}`, text] as const),
    // The names alone tell the checks what will be there.
    ...(secrets.length > 0
      ? [
          [
            `${folder}/${secretsExample}`,
            secrets.map(({ name }) => `${name}=\n`).join(""),
          ] as const,
        ]
      : []),
  ]);
  const found = checkRepo(after, options).filter(
    (one) => one.level === "error" && !before.has(keyOf(one)),
  );
  const texts = found.map(({ file, text }) => {
    const [, other = id] = file.split("/");
    // When two apps want the same, the checks blame the one that comes later in the alphabet.
    return text.replace(`The app ${id} `, `The app ${other} `);
  });
  return [...new Set(texts)].map((text) => ({ field: "app", text }));
}

/** Checks the finished files once more, now with the encrypted secrets. */
export function checkFinished(
  files: Map<string, string>,
  id: string,
  { machine, repo }: Surroundings,
): string[] {
  const folder = `${machine.id}/${id}`;
  const keyOf = ({ file, text }: { file: string; text: string }) =>
    `${file} ${text}`;
  const before = new Set(checkRepo(repo).map(keyOf));
  const after = new Map([
    ...repo,
    ...[...files].map(([path, text]) => [`${folder}/${path}`, text] as const),
  ]);
  return checkRepo(after)
    .filter((one) => one.level === "error" && !before.has(keyOf(one)))
    .map(({ text }) => text);
}
