import { expect, test } from "bun:test";
import type { Den } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import { LiveState } from "../../core/state.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import type { HomeSection } from "../../core/types.ts";
import { profileApi } from "./api.ts";

const tile = (number: number) => number.toString(16).padStart(32, "0");

const section = (name: string, ...tiles: number[]): HomeSection => ({
  name,
  tiles: tiles.map(tile),
});

function setUp(database = openTestDatabase()) {
  const start = () => {
    const state = new LiveState([], []);
    const api = profileApi(database)({ state } as Den);
    const post = async (
      path: "/api/profile" | "/api/profile/home",
      body: unknown,
    ) =>
      api[path]!.POST!(
        new Request(`http://den${path}`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
        undefined as never,
      );
    const saveName = (name: unknown) => post("/api/profile", { name });
    const saveHome = (revision: number, sections: unknown) =>
      post("/api/profile/home", { revision, sections });
    const postHome = (body: unknown) => post("/api/profile/home", body);
    return {
      state,
      saveName,
      saveHome,
      postHome,
      profile: () => state.read().profile,
    };
  };
  return { database, start };
}

const refusal = async (work: () => Promise<unknown>) => {
  try {
    await work();
  } catch (error) {
    if (error instanceof Problem) {
      return { status: error.status, problem: error.message };
    }
    throw error;
  }
  throw new Error("Expected the request to fail.");
};

test("the name is kept over a restart, and an empty one takes it away", async () => {
  const { start } = setUp();
  const first = start();
  expect(first.profile().name).toBeUndefined();
  await first.saveName("  Ana   María ");
  expect(first.profile().name).toBe("Ana María");
  expect(start().profile().name).toBe("Ana María");

  await expect(first.saveName("x".repeat(41))).rejects.toThrow("too long");
  await expect(first.saveName(7)).rejects.toThrow("isn't valid");
  expect(first.profile().name).toBe("Ana María");

  await first.saveName(" ");
  expect(first.profile().name).toBeUndefined();
  expect(start().profile().name).toBeUndefined();
});

test("the home layout persists across restarts, keeps the name, and resets with a higher revision", async () => {
  const { database, start } = setUp();
  const first = start();
  expect(first.profile().home).toBeUndefined();

  const layout = [
    { name: "Living room", tiles: [tile(1), tile(2)] },
    { name: "Empty", tiles: [] },
  ];
  const response = await first.saveHome(0, [
    { name: "  Living room  ", tiles: [tile(1), tile(2)] },
    { name: "Empty", tiles: [] },
  ]);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ revision: 1, sections: layout });
  expect(first.profile().home).toEqual({ revision: 1, sections: layout });

  await first.saveName("Ana");
  expect(first.profile()).toMatchObject({
    name: "Ana",
    home: { revision: 1, sections: layout },
  });
  expect(start().profile().home).toEqual(first.profile().home);

  const reset = await first.saveHome(1, null);
  expect(reset.status).toBe(200);
  expect(await reset.json()).toEqual({ revision: 2, sections: null });
  expect(first.profile().name).toBe("Ana");
  expect(first.profile().home).toEqual({ revision: 2, sections: null });

  await first.saveName("");
  expect(first.profile().name).toBeUndefined();
  expect(first.profile().home).toEqual({ revision: 2, sections: null });
  expect(start().profile().home).toEqual({ revision: 2, sections: null });

  await expect(first.saveHome(1, [])).rejects.toThrow(
    "changed on another device",
  );
  database
    .query("UPDATE preferences SET value = ? WHERE key = ?")
    .run("{", "home");
  expect(start().profile().home).toBeUndefined();
  expect((await start().saveHome(0, [])).status).toBe(200);
});

test("invalid home layouts are refused without changing what was saved", async () => {
  const { start } = setUp();
  const { profile, saveHome, postHome } = start();
  await saveHome(0, [section("Living room", 1)]);
  const before = profile().home;

  const invalidSections: unknown[] = [
    undefined,
    {},
    "sections",
    [{ name: "  ", tiles: [] }],
    [{ name: 7, tiles: [] }],
    [{ name: "x".repeat(301), tiles: [] }],
    [
      { name: "Living room", tiles: [] },
      { name: " living room ", tiles: [] },
    ],
    [{ name: "Living room", tiles: [tile(10).toUpperCase()] }],
    [{ name: "Living room", tiles: [tile(1).slice(0, 31)] }],
    [{ name: "Living room", tiles: ["z".repeat(32)] }],
    [{ name: "Living room", tiles: [tile(1), tile(1)] }],
    [section("One", 1), section("Two", 1)],
    [{ name: "Living room", tiles: "not tiles" }],
    [{ name: "Living room", tiles: [], url: "https://secret.example.com" }],
    [{ name: "Living room", tiles: [], app: "jellyfin" }],
  ];
  for (const sections of invalidSections) {
    expect((await refusal(() => saveHome(1, sections))).status).toBe(400);
  }

  const invalidBodies: unknown[] = [
    null,
    [],
    { revision: 1 },
    { sections: [] },
    { revision: 1, sections: [], url: "https://secret.example.com" },
    { revision: "1", sections: [] },
    { revision: -1, sections: [] },
    { revision: 1.5, sections: [] },
    { revision: 1, sections: [{ name: "A", tiles: [] }], extra: true },
  ];
  for (const body of invalidBodies) {
    expect((await refusal(() => postHome(body))).status).toBe(400);
  }

  expect(profile().home).toEqual(before);
  const stored = JSON.stringify(profile().home);
  expect(stored).not.toContain("secret.example.com");
  expect(stored).not.toContain("jellyfin");
});

test("empty sections and the size bounds are allowed on their own", async () => {
  const { start } = setUp();
  const { profile, saveHome } = start();
  expect(profile().home).toBeUndefined();

  expect((await saveHome(0, [])).status).toBe(200);
  expect(profile().home).toEqual({ revision: 1, sections: [] });

  const sections = Array.from({ length: 100 }, (_, i) =>
    section(
      `Section ${i}`,
      ...Array.from({ length: 10 }, (_, j) => i * 10 + j + 1),
    ),
  );
  expect(
    (await refusal(() => saveHome(1, [...sections, section("Too many")])))
      .status,
  ).toBe(400);
  expect(
    (
      await refusal(() =>
        saveHome(1, [
          section("Section 0", ...Array.from({ length: 11 }, (_, j) => j + 1)),
          ...sections.slice(1).map((one, i) => {
            const number = (i + 1) * 10;
            return section(
              one.name,
              ...Array.from({ length: 10 }, (_, j) => number + j + 2),
            );
          }),
        ]),
      )
    ).status,
  ).toBe(400);
  const ok = await saveHome(1, sections);
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ revision: 2 });
  expect(profile().home?.sections).toHaveLength(100);
  expect(profile().home?.sections?.flatMap(({ tiles }) => tiles)).toHaveLength(
    1000,
  );
});

test("concurrent home saves have one winner and stale revisions are refused", async () => {
  const { start } = setUp();
  const first = start();

  const results = await Promise.allSettled([
    first.saveHome(0, [section("First", 1)]),
    first.saveHome(0, [section("Second", 2)]),
  ]);
  const fulfilled = results.filter(
    (one): one is PromiseFulfilledResult<Response> =>
      one.status === "fulfilled",
  );
  expect(fulfilled).toHaveLength(1);
  const refused = results.find(
    (one): one is PromiseRejectedResult => one.status === "rejected",
  );
  expect(refused?.reason).toBeInstanceOf(Problem);
  expect((refused?.reason as Problem).status).toBe(409);
  const winner = (await fulfilled[0]!.value.json()) as {
    revision: number;
    sections: HomeSection[] | null;
  };
  expect(winner.revision).toBe(1);
  expect(first.profile().home).toEqual(winner);
  expect(start().profile().home).toEqual(winner);

  expect((await refusal(() => first.saveHome(0, []))).status).toBe(409);
  expect((await refusal(() => first.saveHome(2, []))).status).toBe(409);
  const next = await first.saveHome(1, null);
  expect(await next.json()).toEqual({ revision: 2, sections: null });
  expect(first.profile().home).toEqual({ revision: 2, sections: null });
  expect(start().profile().home).toEqual({ revision: 2, sections: null });
});

const router = {
  id: tile(11),
  name: "Router",
  url: "http://router.example.com:8080/admin",
};

test("links and positions share a revision, including after a restart or an older client saves", async () => {
  const { database, start } = setUp();
  const first = start();
  const sections = [section("Desk", 11)];
  const before = { revision: 1, sections, links: [router] };
  const saved = await first.postHome({
    revision: 0,
    sections,
    links: [{ ...router, name: " Router ", url: " " + router.url + " " }],
  });
  expect(await saved.json()).toEqual(before);
  expect(start().profile().home).toEqual(before);
  expect(first.state.read().bookmarks).toEqual([
    { linkId: router.id, name: "Router", url: router.url, group: "Links" },
  ]);
  // The previous den must still be able to read its layout if the app is rolled back.
  const row = database
    .query<{ value: string }, []>(
      "SELECT value FROM preferences WHERE key = 'home'",
    )
    .get()!;
  expect(JSON.parse(row.value)).toEqual({ revision: 1, sections });

  const other = start();
  const moved = await first.saveHome(1, [section("Kitchen", 11)]);
  expect(await moved.json()).toMatchObject({ revision: 2, links: [router] });
  const stale = () => other.postHome({ revision: 1, sections, links: [] });
  expect((await refusal(stale)).status).toBe(409);
  const reset = await first.saveHome(2, null);
  expect(await reset.json()).toEqual({
    revision: 3,
    sections: null,
    links: [router],
  });
  expect(start().profile().home?.links).toEqual([router]);
  await first.postHome({ revision: 3, sections: [], links: [] });
  expect(first.state.read().bookmarks).toEqual([]);
  expect(start().profile().home).toEqual({ revision: 4, sections: [] });
  expect((await refusal(() => other.saveHome(3, sections))).status).toBe(409);
});

test("invalid links cannot replace the saved links or layout", async () => {
  const { start } = setUp();
  const { profile, postHome, state } = start();
  await postHome({
    revision: 0,
    sections: [section("Desk", 11)],
    links: [router],
  });
  const before = profile().home;
  const invalid = [
    "javascript:alert(1)",
    "ftp://files.example.com",
    "/relative",
    "//example.com",
    "https:example.com",
    "https://",
    "https://user:pass@router.example.com",
    "http://user@router.example.com",
    "https://host.example.com/" + "a".repeat(2048),
  ];
  for (const links of [
    {},
    null,
    [null],
    [router, router],
    [{ ...router, name: " " }],
    [{ ...router, name: "a".repeat(81) }],
    [{ ...router, id: tile(11).toUpperCase() }],
    [{ ...router, id: "short" }],
    [{ ...router, extra: true }],
    [{ ...router, url: 7 }],
    [{ ...router, name: 7 }],
    Array.from({ length: 101 }, (_, i) => ({ ...router, id: tile(i) })),
    ...invalid.map((url) => [{ ...router, url }]),
  ]) {
    const result = await refusal(() =>
      postHome({ revision: 1, sections: [], links }),
    );
    expect(result.status).toBe(400);
  }
  state.setDens({
    role: "main",
    home: {
      url: "https://home.den.example.com",
      appId: "server/den",
      machineId: "server",
      connected: true,
      machines: ["server"],
    },
  });
  const unsafe = () =>
    postHome({
      revision: 1,
      sections: [],
      links: [{ ...router, url: "https://router.den.example.com" }],
    });
  expect((await refusal(unsafe)).problem).toContain("share");
  expect(profile().home).toEqual(before);
  expect(start().profile().home).toEqual(before);
});
