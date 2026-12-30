import { expect, test } from "bun:test";
import type { Den } from "../../core/den.ts";
import type { Driver, Problem } from "../../core/drivers.ts";
import { Operations } from "../../core/operations.ts";
import { LiveState } from "../../core/state.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import type { ConfigSource } from "../../core/types.ts";
import { configApi } from "./api.ts";

function setUp(source: Partial<ConfigSource>) {
  const asked: string[] = [];
  const driver = {
    ...{ id: "apps", name: "Apps", changeApp() {} },
    keepConfig: async (id: string) => void asked.push(`keep ${id}`),
    applyConfig: async (id: string) => void asked.push(`apply ${id}`),
  };
  const state = new LiveState([], [driver as unknown as Driver]);
  state.report("apps", {
    connection: { state: "connected" },
    configSources: [{ id: "git", name: "Git", changes: [], ...source }],
  });
  const operations = new Operations(openTestDatabase(), state);
  const api = configApi({ state, operations } as Den);
  const post = async (path: "keep" | "apply", body: object = {}) => {
    const request = new Request("http://den/", {
      method: "POST",
      body: JSON.stringify({ id: "git", ...body }),
    });
    try {
      const route = api[`/api/config/${path}`]!;
      return String((await route.POST!(request, undefined as never)).status);
    } catch (error) {
      const { status, message } = error as Problem;
      return `${status} ${message}`;
    }
  };
  return { post, asked };
}

test("changes are kept only while they're on trial", async () => {
  const late = setUp({});
  expect(await late.post("keep")).toStartWith("409 These changes were undone");
  const trial = {
    titles: ["Close incoming ports"],
    until: "2027-01-02T14:35:00.000Z",
  };
  const { post, asked } = setUp({ trial });
  expect(await post("keep")).toBe("204");
  expect(asked).toEqual(["keep git"]);
});

test("what is only shown is never applied", async () => {
  const shown = {
    ...{ id: "debian 0", kind: "machine" as const, isOnlyShown: true as const },
    title: "Install the package restic",
  };
  const { post, asked } = setUp({ changes: [shown] });
  expect(await post("apply", { seen: [shown] })).toBe(
    "409 Git has no changes to apply. Check for new ones first.",
  );
  expect(asked).toEqual([]);

  // The app next to it is all that somebody has to agree to.
  const app = { id: "wiki", kind: "add" as const, title: "Install Wiki" };
  const both = setUp({ changes: [shown, app] });
  expect(await both.post("apply", { seen: [app] })).toStartWith("20");
  expect(both.asked).toEqual(["apply git"]);
});
