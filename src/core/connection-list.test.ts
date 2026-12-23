import { expect, test } from "bun:test";
import { endingToken, listConnections, lostTitle } from "./connection-list.ts";
import type { Alert, DenState, Machine } from "./types.ts";

const machine = (id: string, online: boolean | null): Machine => ({
  ...{ id, name: id === "home" ? "Home" : "Attic", online, capabilities: [] },
});
const state: Partial<DenState> = {
  machines: [machine("home", true), machine("attic", false)],
  connections: [
    {
      ...{ id: "github", name: "GitHub", purpose: "Your settings" },
      state: "connected",
      tokens: [{ name: "GITHUB_TOKEN", endsAt: "2026-03-20T00:00:00Z" }],
    },
    // Part of a machine, and no connection of its own.
    { id: "storage:home", name: "Storage on Home", state: "failed" },
    {
      ...{ id: "agent:home", name: "Apps and system of Home", isMachine: true },
      state: "connected",
      tokens: [{ name: "REGISTRY", endsAt: "2027-01-01T00:00:00Z" }],
    },
    {
      ...{ id: "agent:attic", name: "Apps and system of Attic" },
      ...{ state: "failed", isMachine: true },
      ...{ problem: "Attic doesn't answer.", advice: "Restart the machine." },
    },
  ],
  apps: [{ machineId: "home" }, { machineId: "home" }] as DenState["apps"],
  vms: [{ machineId: "home" }] as DenState["vms"],
  backups: [
    {
      ...{ id: "home", machineId: "home", hasPassword: true },
      ...{ items: [], pools: [], disks: [] },
      targets: [
        {
          ...{ id: "home/Drive", name: "Drive", kind: "cloud" },
          problems: [{ kind: "failed", text: "The sign-in has ended." }],
        },
      ],
    },
  ],
  dens: { role: "main" },
};

test("services, machines and places for backups are listed, each once", () => {
  expect(listConnections(state)).toMatchObject([
    { id: "github", kind: "service", state: "connected", source: "github" },
    {
      ...{ id: "machine/home", state: "connected", source: "agent:home" },
      purpose: "2 apps and 1 VM",
      tokens: [{ name: "REGISTRY" }],
    },
    {
      ...{ id: "machine/attic", state: "failed", name: "Attic" },
      ...{ problem: "Attic doesn't answer.", advice: "Restart the machine." },
    },
    {
      ...{ id: "backups/home/Drive", kind: "backups", state: "failed" },
      purpose: "Copies of your data from Home",
      problem: "The sign-in has ended.",
    },
  ]);
  expect(listConnections({})).toEqual([]);
});

test("the other den is one of them, on both sides", () => {
  const home = {
    ...{ url: "https://home.den.example.com", appId: "home/home-den" },
    ...{ machineId: "home", connected: false, machines: [] },
  };
  expect(listConnections({ dens: { role: "main", home } })).toMatchObject([
    { id: "home-den", state: "failed", machineId: "home" },
  ]);
  const main = { url: "https://den.example.com", answers: true };
  expect(listConnections({ dens: { role: "home", main } })).toMatchObject([
    { id: "main-den", state: "connected" },
  ]);
});

test("a token counts two weeks before its end, and after it", () => {
  const [github] = listConnections(state);
  const at = (date: string) => endingToken(github!, Date.parse(date))?.name;
  expect(at("2026-03-01T00:00:00Z")).toBeUndefined();
  expect(at("2026-03-07T00:00:00Z")).toBe("GITHUB_TOKEN");
  expect(at("2026-04-01T00:00:00Z")).toBe("GITHUB_TOKEN");
});

test("a service is named as it is, and a part of the state as what is missing", () => {
  expect(lostTitle({ name: "GitHub", purpose: "" })).toBe(
    "No connection to GitHub",
  );
  expect(lostTitle({ name: "Storage on Home" })).toBe(
    "Couldn't load storage on Home",
  );
});

test("what else is wrong with a service is told once, on its own page", () => {
  const alert = (id: string, more = {}): Alert => ({
    ...{ id, source: "github", level: "warning", title: id, text: id },
    since: "2026-03-10T00:00:00Z",
    ...more,
  });
  const alerts = [
    alert("another"),
    // The line of the token and the problem of the connection say these.
    alert("github/token/GITHUB_TOKEN"),
    alert("github/machines", { text: "GitHub refuses it." }),
    alert("ntfy", { source: "ntfy" }),
  ];
  const [github] = listConnections({
    alerts,
    connections: [{ ...state.connections![0]!, problem: "GitHub refuses it." }],
  });
  expect(github!.alerts?.map(({ id }) => id)).toEqual(["another"]);
  expect(listConnections(state)[0]!.alerts).toBeUndefined();
});
