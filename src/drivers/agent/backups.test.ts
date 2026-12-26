import { expect, test } from "bun:test";
import type { BackupsState, Request } from "../../agent/protocol.ts";
import { machineFormat } from "../../config/machine.ts";
import type { Progress } from "../../core/drivers.ts";
import { aboutBackups, agentBackups, describeBackups } from "./backups.ts";
import type { Place } from "./apps.ts";
import type { Link } from "./link.ts";
import { realPace } from "./pace.ts";

const at = "2026-01-01T00:00:00.000Z";
const state = (change: Partial<BackupsState> = {}): BackupsState => ({
  ...{ now: at, hasPassword: true, targets: [], items: [], vms: [] },
  ...{ disks: [], ...change },
});
const drive: BackupsState["targets"][number] = {
  ...{ name: "Drive", kind: "rclone", alerts: [] },
};
const wiki = (backups: { target: string; at?: string }[], more = {}) => ({
  ...{ item: { kind: "app" as const, app: "wiki" }, name: "Wiki", backups },
  ...more,
});
const titles = (change: Partial<BackupsState>) =>
  aboutBackups({ name: "Home" }, state(change)).map(({ title }) => title);

test("nothing is wrong before the first place is set up", () => {
  expect(titles({ items: [wiki([])] })).toEqual([]);
});

test("each thing that is wrong with a target is one alert", () => {
  const alerts = [
    { kind: "damaged" as const, text: "Repair them." },
    { kind: "late" as const, text: "It is 3 days old." },
  ];
  expect(
    aboutBackups({ name: "Home" }, state({ targets: [{ ...drive, alerts }] })),
  ).toMatchObject([
    { level: "critical", title: "Backups of Home in Drive are damaged" },
    { level: "warning", title: "Backups of Home to Drive are late" },
  ]);
});

test("what goes nowhere has no backup, unless somebody wants it so", () => {
  const targets = [drive];
  expect(titles({ targets, items: [wiki([{ target: "Drive" }])] })).toEqual([]);
  expect(titles({ targets, items: [wiki([])] })).toEqual([
    "Wiki on Home has no backup",
  ]);
  expect(titles({ targets, items: [wiki([], { isLeftOut: true })] })).toEqual(
    [],
  );
  const photos = {
    ...{ item: { kind: "folder" as const, path: "/mnt/tank/photos" } },
    ...{ name: "/mnt/tank/photos", backups: [{ target: "Drive", at }] },
    problem: "It isn't there.",
  };
  expect(titles({ targets, items: [wiki([]), photos] })).toEqual([
    "2 things on Home have no backup",
  ]);
});

test("a VM whose copies fail is named without a backup target too", () => {
  const problem = "The copy didn't arrive in vault/vms.";
  expect(titles({ vms: [{ name: "dev", problem }] })).toEqual([
    "The backup of the VM dev on Home doesn't work",
  ]);
});

const place: Place = { machine: { id: "home", name: "Home" }, hasDen: false };

test("an older agent is asked to update before getting a VM recovery request", async () => {
  const link = {
    name: "Home",
    own: { look: { format: 3 } },
  } as unknown as Link;
  await expect(
    agentBackups(link, place, realPace).listVmCopies("home", "dev"),
  ).rejects.toThrow("Update SnakeDen's program on Home");
});

test("a VM copy is listed through the agent", async () => {
  const listed = {
    disk: "tank/vms/dev",
    to: "vault/vms",
    copies: [
      {
        name: "snakeden-copy-20260105T030000Z",
        guid: "123456",
        at: at,
      },
    ],
  };
  let asked: { request: Request; type: string } | undefined;
  const link = {
    id: "home",
    name: "Home",
    isCopied: false,
    own: { look: { format: machineFormat } },
    ask: async (request: Request, type: string) => {
      asked = { request, type };
      return { type, id: "one", listed };
    },
  } as unknown as Link;
  const actions = agentBackups(link, place, realPace);
  expect(await actions.listVmCopies("home", "dev")).toEqual(listed);
  expect(asked).toEqual({
    request: { kind: "list-vm-copies", vm: "dev" },
    type: "vm-copies",
  });
});

test("a VM copy restore is sent with the settings that were seen", async () => {
  const done = Promise.withResolvers<void>();
  let sent:
    | {
        request: Request;
        id: string;
        options: { onStep: (title: string) => void };
      }
    | undefined;
  const link = {
    id: "home",
    name: "Home",
    isCopied: false,
    own: { look: { format: machineFormat } },
    request: (
      request: Request,
      options: { onStep: (title: string) => void },
      id: string,
    ) => {
      sent = { request, options, id };
      return { done: done.promise };
    },
  } as unknown as Link;
  const actions = agentBackups(link, place, realPace);
  const from = {
    ...{ source: "tank/vms/dev", to: "vault/vms" },
    ...{ snapshot: "snakeden-copy-20260105T030000Z", guid: "123456" },
    disk: "tank/vms/dev-new",
  };
  const steps: string[] = [];
  let continued: string | undefined;
  const progress: Progress = {
    step: (title) => void steps.push(title),
    continues: (id) => void (continued = id),
  };
  const running = actions.restoreVmCopy("home", "dev", from, progress);
  expect(sent?.request).toEqual({
    kind: "restore-vm-copy",
    vm: "dev",
    ...from,
  });
  expect(continued).toBe(sent?.id);
  sent?.options.onStep("Restoring dev");
  expect(steps).toEqual(["Restoring dev"]);
  done.resolve();
  await running;
});

test("a machine can only speak of its own apps and targets", () => {
  const { id, targets, items } = describeBackups(
    { machine: { id: "home", name: "Home" } },
    state({ targets: [drive], items: [wiki([])] }),
    ["tank"],
    undefined,
  );
  expect([id, targets[0]!.id]).toEqual(["home", "home/Drive"]);
  // Nobody knows such an app there.
  expect(items[0]!.appId).toBeUndefined();
});
