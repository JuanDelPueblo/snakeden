import type { TokenEnd } from "../config/token-end.ts";
import { lowerFirst } from "./change-words.ts";
import type { Alert, Connection, DenState, Machine } from "./types.ts";

/** Something that the den depends on and doesn't run itself. Each has a page of its own. */
export type ListedConnection = {
  /** "github", "machine/home-server" or "backups/home-server/Google Drive" */
  id: string;
  kind: "service" | "machine" | "backups" | "den";
  name: string;
  /** What the den has it for. */
  purpose: string;
  state: Connection["state"];
  /** Always set when the state is "failed". Next to "connected", something else needs a hand. */
  problem?: string;
  advice?: string;
  /** When it last answered, as an ISO date. */
  answeredAt?: string;
  /** What else is wrong there, with what to do about it. */
  alerts?: Alert[];
  machineId?: string;
  tokens: TokenEnd[];
  /** The driver that knows more about it. */
  source?: Connection["id"];
};

/** All connections, in a fixed order. The browser and the den count the same ones. */
export function listConnections({
  alerts = [],
  apps = [],
  backups = [],
  connections = [],
  dens,
  machines = [],
  vms = [],
}: Partial<DenState>): ListedConnection[] {
  const nameOf = (id: string) =>
    machines.find((one) => one.id === id)?.name ?? "a machine";
  return [
    ...connections.flatMap((one): ListedConnection[] =>
      one.purpose === undefined
        ? []
        : [
            {
              ...pick(one),
              ...{ id: one.id, kind: "service", name: one.name },
              ...{ purpose: one.purpose, source: one.id },
              ...aboutService(one, alerts),
            },
          ],
    ),
    ...machines.map((machine): ListedConnection => {
      const own = connections.filter(({ id }) => id.endsWith(`:${machine.id}`));
      // Something else than the machine itself can answer for a part of it.
      const main = own.find((one) => one.isMachine) ?? own[0];
      const state =
        machine.online === null
          ? "connecting"
          : machine.online
            ? "connected"
            : "failed";
      return {
        ...(main && pick(main)),
        ...{ id: `machine/${machine.id}`, kind: "machine", state },
        ...{ name: machine.name, machineId: machine.id },
        ...(state === "failed"
          ? {
              problem: main?.problem ?? `${machine.name} doesn't answer.`,
              advice: main?.advice ?? "Restart the machine.",
              answeredAt: machine.offlineSince ?? main?.answeredAt,
            }
          : { problem: undefined, advice: undefined }),
        purpose: countOf(
          machine,
          apps.filter(({ machineId }) => machineId === machine.id).length,
          vms.filter(({ machineId }) => machineId === machine.id).length,
        ),
        tokens: own.flatMap(({ tokens = [] }) => tokens),
        source: main?.id,
      };
    }),
    ...backups.flatMap(({ machineId, targets }) =>
      targets.map(({ id, name, problems, last }): ListedConnection => {
        const [problem] = problems;
        return {
          ...{ id: `backups/${id}`, kind: "backups", name, machineId },
          purpose: `Copies of your data from ${nameOf(machineId)}`,
          state: problem ? "failed" : "connected",
          ...(problem && { problem: problem.text }),
          ...(last && { answeredAt: last.at }),
          tokens: [],
        };
      }),
    ),
    ...otherDen(dens),
  ];
}

/** The page shows the end of a token next to it, and the problem of the connection above all. */
function aboutService(
  { id, tokens = [], problem }: Connection,
  alerts: Alert[],
): Pick<ListedConnection, "alerts"> {
  const own = alerts.filter(
    (one) =>
      one.source === id &&
      one.level !== "info" &&
      !one.machineId &&
      one.text !== problem &&
      !tokens.some(({ name }) => one.id.endsWith(`/${name}`)),
  );
  return own.length > 0 ? { alerts: own } : {};
}

const pick = ({
  state,
  problem,
  advice,
  answeredAt,
  tokens = [],
}: Connection) => ({
  ...{ state, tokens },
  ...(problem && { problem }),
  ...(advice && { advice }),
  ...(answeredAt && { answeredAt }),
});

function otherDen(dens: DenState["dens"] | undefined): ListedConnection[] {
  if (dens?.role === "home") {
    const { answers, answeredAt } = dens.main;
    return [
      {
        ...{ id: "main-den", kind: "den", name: "Main den", tokens: [] },
        purpose: "Changes, settings and new versions",
        state: answers ? "connected" : "failed",
        ...(!answers && { problem: "The main den doesn't answer." }),
        ...(answeredAt && { answeredAt }),
      },
    ];
  }
  if (!dens?.home) return [];
  const { connected, answeredAt, machineId } = dens.home;
  return [
    {
      ...{ id: "home-den", kind: "den", name: "Home den", tokens: [] },
      ...{ purpose: "Works at home while this den is away", machineId },
      state: connected ? "connected" : "failed",
      ...(!connected && { problem: "The home den doesn't answer." }),
      ...(answeredAt && { answeredAt }),
    },
  ];
}

/** For example "15 apps, 4 VMs and 7 disks". */
function countOf({ system }: Machine, apps: number, vms: number): string {
  const disks = system?.disks.length ?? 0;
  const parts = (
    [
      [apps, "app", "apps"],
      [vms, "VM", "VMs"],
      [disks, "disk", "disks"],
    ] as const
  ).flatMap(([count, one, many]) =>
    count > 0 ? `${count} ${count === 1 ? one : many}` : [],
  );
  if (parts.length === 0) return "Apps, disks and updates";
  const last = parts.pop()!;
  return parts.length > 0 ? `${parts.join(", ")} and ${last}` : last;
}

/** How long before its end a token counts as a problem. Long enough for somebody on holiday. */
const soonMs = 14 * 24 * 60 * 60_000;

/** The token that ends first, when that is soon or already over. */
export function endingToken(
  { tokens }: Pick<ListedConnection, "tokens">,
  now: number,
): TokenEnd | undefined {
  const [first] = tokens.toSorted((a, b) => a.endsAt.localeCompare(b.endsAt));
  return first && Date.parse(first.endsAt) - now <= soonMs ? first : undefined;
}

/** The title of a problem with a connection, as every list shows it. */
export const lostTitle = ({
  name,
  purpose,
}: Pick<Connection, "name" | "purpose">): string =>
  purpose === undefined
    ? `Couldn't load ${lowerFirst(name)}`
    : `No connection to ${name}`;
