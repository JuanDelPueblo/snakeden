import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../core/database.ts";
import { startDen } from "../../core/den.ts";
import type { Driver, Report as Tell } from "../../core/drivers.ts";
import { MachineList } from "../../core/machine-list.ts";
import { serveDen } from "../../core/server.ts";
import { readSettings } from "../../core/settings.ts";
import type { App, DenState } from "../../core/types.ts";
import {
  type DenMessage,
  type AgentMessage,
  type Job,
  parseDenMessage,
  protocolVersion,
  type Report,
  type Welcome,
} from "../../agent/protocol.ts";
import {
  hashOf,
  type KeyPair,
  newKeyPair,
  newNonce,
  Seal,
  signText,
  transcript,
  verifyText,
  welcomeText,
} from "../../agent/seal.ts";
import { machineCare } from "./index.ts";
import type { Pace } from "./pace.ts";

const origin = "https://den.example.com";
export const bootA = "aaaaaaaa-0000-4000-8000-000000000000";
export const bootB = "bbbbbbbb-0000-4000-8000-000000000000";

const quickPace: Partial<Pace> = {
  greetingMs: 300,
  silentMs: 3000,
  reportEveryMs: 1,
  graceMs: 150,
  firstMs: 300,
  copiedMs: 400,
  lookMs: 5,
  backMs: 1500,
  appsMs: 500,
  staleMs: 100,
  answerMs: 1000,
  awayMs: 1000,
  changeMs: 5000,
  quickMs: 1000,
  leaveMs: 300,
  arrivalMs: 300,
  askMs: 20,
};

export type TestDen = ReturnType<typeof testDen>;

/** A real den on a real port. Only the system that runs the apps is pretend. */
export function testDen({
  folder = mkdtempSync(join(tmpdir(), "snakeden-agent-")),
  pace,
  repo,
  ...forTests
}: {
  folder?: string;
  pace?: Partial<Pace>;
  repo?: string;
  now?: () => number;
  ownBootId?: string;
  releaseKey?: string;
} = {}) {
  const database: Database = openDatabase(folder);
  const machines = new MachineList();
  const stopping = new AbortController();
  const { care, door } = machineCare(
    {
      database,
      dataFolder: folder,
      url: new URL(origin),
      machines,
      agentFolder: join(folder, "agent"),
      repo,
    },
    { ownBootId: "none", ...forTests, pace: { ...quickPace, ...pace } },
  );
  let tellApps: Tell = () => {};
  const apps: Driver = {
    id: "apps",
    name: "Apps",
    run: (tell) => {
      tellApps = tell;
      return new Promise(() => {});
    },
  };
  // Only a driver of apps has this.
  Object.assign(apps, { changeApp: async () => {} });
  const den = startDen(
    { machines, drivers: [apps], database },
    stopping.signal,
  );
  care.start(den, stopping.signal);
  const settings = {
    ...readSettings({
      DEN_URL: origin,
      DEN_PASSWORD: "a long password",
      DEN_SESSION_KEY: "k".repeat(32),
      SAMPLE: "empty",
    }),
    port: 0,
  };
  const server = serveDen(den, settings, [], {}, door);
  return {
    care,
    database,
    den,
    folder,
    machines,
    url: server.url.origin,
    tellApps: (update: Parameters<Tell>[0]) => tellApps(update),
    machine: (id: string) =>
      den.state.read().machines.find((one) => one.id === id),
    connection: (id: string) =>
      den.state.read().connections.find((one) => one.id === `agent:${id}`),
    async stop({ keepFolder = false } = {}) {
      stopping.abort();
      await server.stop(true);
      database.close();
      if (!keepFolder) rmSync(folder, { recursive: true });
    },
  };
}

export async function until(
  isTrue: () => unknown,
  what = isTrue.toString(),
): Promise<void> {
  const end = performance.now() + 3000;
  while (!isTrue()) {
    if (performance.now() > end) throw new Error(`Still waiting for ${what}`);
    await Bun.sleep(3);
  }
}

export const untilState = (
  { den }: TestDen,
  isTrue: (state: Readonly<DenState>) => unknown,
) => until(() => isTrue(den.state.read()), isTrue.toString());

/** A plain connection, before anybody has proved anything. */
export async function dial(url: string, client?: string) {
  const socket = new WebSocket(`${url.replace("http", "ws")}/agent/connect`, {
    headers: client ? { "x-forwarded-for": client } : {},
  } as unknown as string[]);
  const arrived: string[] = [];
  let wake = () => {};
  let isClosed = false;
  const closed = new Promise<void>((resolve) => {
    socket.onclose = () => {
      isClosed = true;
      resolve();
      wake();
    };
  });
  socket.onmessage = ({ data }) => {
    arrived.push(String(data));
    wake();
  };
  const next = async (): Promise<string> => {
    while (arrived.length === 0) {
      if (isClosed) throw new Error("The connection is closed.");
      await new Promise<void>((resolve) => (wake = resolve));
    }
    return arrived.shift()!;
  };
  return {
    next,
    json: async () => JSON.parse(await next()),
    send: (text: string) => socket.send(text),
    close: () => socket.close(),
    closed,
    isClosed: () => isClosed,
  };
}
export type Socket = Awaited<ReturnType<typeof dial>>;

export type Identity = {
  keys: KeyPair;
  denKey: string;
  machineId: string;
  run: string;
};

/** Splits what the pasted command ends with. */
export function readCommand(command: string) {
  const [, key = "", denKey = ""] = /(\S{43})\.(\S{43})$/.exec(command) ?? [];
  return { key, denKey };
}

type Wanted =
  | { kind: "join"; key: string; keys: KeyPair; denKey: string }
  | ({ kind: "connect" } & Identity);

/** Makes the first message, and what the den has to sign for it. */
export function greetingFor(denNonce: string, wanted: Wanted) {
  const nonce = newNonce();
  const isJoin = wanted.kind === "join";
  const parts = {
    kind: wanted.kind,
    denNonce,
    agentNonce: nonce,
    agentKey: wanted.keys.publicKey,
    denKey: wanted.denKey,
    subject: isJoin ? hashOf(wanted.key) : wanted.machineId,
    run: isJoin ? "" : wanted.run,
  };
  const { privateKey, publicKey } = wanted.keys;
  const signature = signText(privateKey, publicKey, transcript(parts, "agent"));
  const message = {
    type: wanted.kind,
    protocol: protocolVersion,
    nonce,
    signature,
    ...(isJoin
      ? { key: wanted.key, publicKey }
      : { machineId: wanted.machineId, run: wanted.run }),
  };
  return { parts, message };
}

export class Refused extends Error {}

/** Greets as the real agent does, and speaks sealed from then on. */
export async function greet(url: string, wanted: Wanted, client?: string) {
  const socket = await dial(url, client);
  const { nonce } = await socket.json();
  const { parts, message } = greetingFor(nonce, wanted);
  socket.send(JSON.stringify(message));
  const answer = await socket.json();
  if (answer.type === "refused") throw new Refused(answer.problem);
  const { machineId, denKey, signature } = answer as Welcome;
  const welcome = welcomeText(parts, answer);
  if (denKey !== wanted.denKey || !verifyText(denKey, welcome, signature)) {
    throw new Error("This is another den.");
  }
  const seal = new Seal({
    side: "agent",
    own: wanted.keys,
    other: denKey,
    welcome,
  });
  let sent = 0;
  return {
    socket,
    seal,
    machineId,
    url: answer.url as string,
    sent: () => sent,
    send(message: AgentMessage) {
      sent++;
      socket.send(seal.close(message));
    },
    hear: async (): Promise<DenMessage> =>
      parseDenMessage(seal.open(await socket.next())),
  };
}

/** Invites a machine and lets it join. */
export async function joinDen(
  den: TestDen,
  machine: { name: string } | { id: string } = { name: "Cloud server" },
): Promise<Identity> {
  const { key, denKey } = readCommand(den.care.invite(machine).command);
  const keys = newKeyPair();
  const line = await greet(den.url, { kind: "join", key, keys, denKey });
  line.socket.close();
  return { keys, denKey, machineId: line.machineId, run: newNonce() };
}

type RequestMessage = Extract<DenMessage, { type: "request" }>;

/** Connects as the service of a machine that has joined, and reports once. */
export async function agentOf(
  den: TestDen,
  identity: Identity,
  report: Partial<Report> = {},
) {
  const line = await greet(den.url, { kind: "connect", ...identity });
  const requests: RequestMessage[] = [];
  let wasHeard = false;
  void (async () => {
    for (;;) {
      const message = await line.hear();
      if (message.type === "heard") wasHeard = true;
      if (message.type === "request") requests.push(message);
    }
  })().catch(() => {});
  const tell = (report: Partial<Report>) =>
    line.send({ type: "report", report: reportOf(report) });
  tell(report);
  await until(
    () =>
      wasHeard &&
      den.machine(identity.machineId)?.system?.bootId ===
        (report.bootId ?? bootA) &&
      den.connection(identity.machineId)?.state === "connected",
    "the first report",
  );
  return {
    ...line,
    tell,
    requests,
    async request() {
      await until(() => requests.length > 0, "a request");
      return requests.shift()!;
    },
    job: (
      { id, request }: RequestMessage,
      job: Pick<Job, "status"> & Partial<Job>,
    ) => line.send({ type: "job", job: { id, kind: request.kind, ...job } }),
    async leave() {
      line.socket.close();
      await line.socket.closed;
    },
  };
}

export function reportOf(change: Partial<Report> = {}): Report {
  return {
    now: new Date().toISOString(),
    bootId: bootA,
    startedAt: "2026-01-02T03:04:05.000Z",
    agentVersion: 1,
    architecture: "x64",
    system: "Debian GNU/Linux 13 (trixie)",
    disks: [],
    fileSystems: [],
    pools: [],
    jobs: [],
    ...change,
  };
}

export const appOn = (
  machineId: string,
  name: string,
  state: App["state"] = "running",
): App => ({
  id: `${machineId}/${name.toLowerCase()}`,
  machineId,
  name,
  state,
  services: [],
  links: [],
  updateAvailable: false,
  actions: [],
});
