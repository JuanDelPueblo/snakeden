import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layoutOf } from "../apps/layout.ts";
import { Store } from "../store.ts";
import type { Client } from "../command/client.ts";
import type { Run } from "../run.ts";
import { AgentProblem } from "../system.ts";
import { ownDenStep } from "./own-den.ts";
import { restoreStep } from "./restore.ts";

type RestoreResult = { status: "succeeded" | "failed"; problem?: string };

/** A service with apps, backups and a restore that does only what a test says. */
function fakeClient({
  deployed = {},
  targets = ["Vault"],
  restore = () => ({ status: "succeeded" }),
}: {
  deployed?: Record<string, boolean>;
  targets?: string[];
  restore?: (request: {
    kind: string;
    target?: string;
  }) => RestoreResult | Promise<RestoreResult>;
}) {
  const apps = new Map(Object.entries(deployed));
  const requests: { kind: string; target?: string }[] = [];
  const state = async () => ({
    apps: {
      apps: [...apps].map(([id, isDeployed]) => ({
        id,
        deployed: isDeployed,
        state: isDeployed ? "running" : "missing",
        busy: false,
      })),
    },
    machine: {},
    backups: { targets: targets.map((name) => ({ name })) },
  });
  const client = {
    state,
    requireState: state,
    async request(request: { kind: string; target?: string }) {
      requests.push(request);
      const result = await restore(request);
      return {
        id: "job",
        kind: request.kind,
        status: result.status,
        ...(result.problem && { problem: result.problem }),
      };
    },
  } as unknown as Client;
  return {
    client,
    requests,
    setDeployed(app: string, isDeployed: boolean) {
      apps.set(app, isDeployed);
    },
  };
}

test("a failed restore of the SnakeDen stops setup and says how to go on", async () => {
  const isBack = false;
  let failed = 0;
  const { client, requests } = fakeClient({
    deployed: { snakeden: false, notes: false },
    restore: () => ({ status: "failed", problem: "snakeden has no backup." }),
  });
  const step = restoreStep(client, "Vault", ["snakeden", "notes"], {
    broken: () => [],
    main: {
      app: "snakeden",
      isBack: () => isBack,
      failed: () => {
        failed++;
      },
    },
  });
  const error = await step.apply(() => {}).catch((caught: Error) => caught);
  expect(error).toBeInstanceOf(AgentProblem);
  expect((error as Error).message).toContain(
    'The main den couldn\'t be restored from "Vault"',
  );
  expect((error as Error).message).toContain("snakeden has no backup.");
  expect((error as Error).message).toContain(
    "SNAKEDEN_RESTORE=no snakeden setup --again",
  );
  expect((error as Error).message).toContain(
    "You will need to add the other machines again",
  );
  expect(failed).toBe(1);
  expect(isBack).toBe(false);
  expect(requests).toEqual([{ kind: "restore-machine", target: "Vault" }]);
});

test("a restore that leaves the SnakeDen missing still stops setup", async () => {
  let failed = 0;
  const { client } = fakeClient({
    deployed: { snakeden: false },
    restore: () => ({ status: "succeeded" }),
  });
  const step = restoreStep(client, "Vault", ["snakeden"], {
    broken: () => [],
    main: {
      app: "snakeden",
      isBack: () => false,
      failed: () => {
        failed++;
      },
    },
  });
  const error = await step.apply(() => {}).catch((caught: Error) => caught);
  expect(error).toBeInstanceOf(AgentProblem);
  expect((error as Error).message).toContain(
    "The restore finished, but the data of SnakeDen on this machine is still missing.",
  );
  expect((error as Error).message).toContain(
    "SNAKEDEN_RESTORE=no snakeden setup --again",
  );
  expect(failed).toBe(1);
});

test("the SnakeDen is planned for restore even when its app is deployed but its data is missing", async () => {
  const { client } = fakeClient({
    deployed: { snakeden: true, notes: true },
  });
  const step = restoreStep(client, "Vault", ["snakeden"], {
    broken: () => [],
    main: { app: "snakeden", isBack: () => false },
  });
  expect(await step.needed()).toEqual(["Restore snakeden from Vault"]);
});

test("a restore that is skipped because another app is broken stops setup for the SnakeDen", async () => {
  let failed = 0;
  const { client, requests } = fakeClient({
    deployed: { snakeden: false, notes: true },
  });
  const step = restoreStep(client, "Vault", ["snakeden", "notes"], {
    broken: () => ["notes"],
    main: {
      app: "snakeden",
      isBack: () => false,
      failed: () => {
        failed++;
      },
    },
  });
  const error = await step.apply(() => {}).catch((caught: Error) => caught);
  expect(error).toBeInstanceOf(AgentProblem);
  expect((error as Error).message).toContain(
    "The restore was skipped, because it would also replace the data of notes.",
  );
  expect((error as Error).message).toContain(
    "SNAKEDEN_RESTORE=no snakeden setup --again",
  );
  expect(failed).toBe(1);
  expect(requests).toEqual([]);
});

test("the SnakeDen comes back although another app has no backup", async () => {
  let isBack = false;
  let failed = 0;
  const said: string[] = [];
  const { client } = fakeClient({
    deployed: { snakeden: false, notes: false },
    restore: () => {
      isBack = true;
      return { status: "failed", problem: "notes has no backup." };
    },
  });
  const step = restoreStep(client, "Vault", ["snakeden", "notes"], {
    broken: () => [],
    main: {
      app: "snakeden",
      isBack: () => isBack,
      failed: () => {
        failed++;
      },
    },
  });
  await step.apply((line) => said.push(line));
  expect(failed).toBe(0);
  expect(isBack).toBe(true);
  expect(said).toContain("notes has no backup.");
  expect(await step.needed()).toEqual([]);
});

test("a restore of only other apps still says a failure without stopping", async () => {
  const said: string[] = [];
  const { client, requests } = fakeClient({
    deployed: { notes: false },
    restore: () => ({ status: "failed", problem: "notes has no backup." }),
  });
  const step = restoreStep(client, "Vault", ["notes"], {
    broken: () => [],
  });
  await step.apply((line) => said.push(line));
  expect(said).toEqual(["notes has no backup."]);
  expect(requests).toHaveLength(1);
});

test("an error while restoring the SnakeDen stops setup with the recovery text", async () => {
  let failed = 0;
  const { client } = fakeClient({
    deployed: { snakeden: false },
    restore: () => {
      throw new Error("The service stopped.");
    },
  });
  const step = restoreStep(client, "Vault", ["snakeden"], {
    broken: () => [],
    main: {
      app: "snakeden",
      isBack: () => false,
      failed: () => {
        failed++;
      },
    },
  });
  const error = await step.apply(() => {}).catch((caught: Error) => caught);
  expect(error).toBeInstanceOf(AgentProblem);
  expect((error as Error).message).toContain("The service stopped.");
  expect((error as Error).message).toContain(
    "SNAKEDEN_RESTORE=no snakeden setup --again",
  );
  expect(failed).toBe(1);
});

test("a broken app still skips restore for other apps only, as before", async () => {
  const said: string[] = [];
  const { client, requests } = fakeClient({
    deployed: { notes: false },
  });
  const step = restoreStep(client, "Vault", ["notes"], {
    broken: () => ["notes"],
  });
  await step.apply((line) => said.push(line));
  expect(said.join("\n")).toContain("Nothing is restored");
  expect(said.join("\n")).toContain('snakeden restore --all "Vault"');
  expect(requests).toEqual([]);
});

test("taking back an introduction removes the new identity and history files", async () => {
  const root = mkdtempSync(join(tmpdir(), "setup-own-den-"));
  try {
    const store = new Store(root);
    let undo: (() => void) | undefined;
    const step = ownDenStep({
      run: pretendRun,
      root,
      store,
      service: { stop: async () => {} },
      app: "snakeden",
      url: "https://den.example.org",
      machine: "home-server",
      name: "Home server",
      denUser: process.getuid!(),
      onApply: (takeBack) => {
        undo = takeBack;
      },
    });
    await step.apply(() => {});
    const data = layoutOf(root).app("snakeden").data;
    expect(existsSync(join(data, "den-key.json"))).toBe(true);
    expect(existsSync(join(data, "own-machine.json"))).toBe(true);
    expect(existsSync(join(root, "state.json"))).toBe(true);
    expect(existsSync(join(root, "pending.json"))).toBe(true);
    undo!();
    expect(existsSync(join(data, "den-key.json"))).toBe(false);
    expect(existsSync(join(data, "own-machine.json"))).toBe(false);
    expect(existsSync(join(root, "state.json"))).toBe(false);
    expect(existsSync(join(root, "state.copy.json"))).toBe(false);
    expect(existsSync(join(root, "pending.json"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("taking back an introduction restores files from before and leaves restored data alone", async () => {
  const root = mkdtempSync(join(tmpdir(), "setup-own-den-"));
  try {
    const data = layoutOf(root).app("snakeden").data;
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "den-key.json"), "old den key");
    writeFileSync(join(root, "state.json"), "old state");
    const store = new Store(root);
    let undo: (() => void) | undefined;
    const step = ownDenStep({
      run: pretendRun,
      root,
      store,
      service: { stop: async () => {} },
      app: "snakeden",
      url: "https://den.example.org",
      machine: "home-server",
      name: "Home server",
      denUser: process.getuid!(),
      onApply: (takeBack) => {
        undo = takeBack;
      },
    });
    await step.apply(() => {});
    // A restore puts the old key back before setup stops.
    writeFileSync(join(data, "den-key.json"), "restored den key");
    undo!();
    expect(readFileSync(join(data, "den-key.json"), "utf8")).toBe(
      "restored den key",
    );
    expect(readFileSync(join(root, "state.json"), "utf8")).toBe("old state");
    expect(existsSync(join(root, "state.copy.json"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const pretendRun: Run = async (command) => {
  if (command[0] === "btrfs" && command[1] === "subvolume") {
    mkdirSync(command.at(-1)!, { recursive: true });
  }
  return { code: 0, out: "", error: "" };
};
