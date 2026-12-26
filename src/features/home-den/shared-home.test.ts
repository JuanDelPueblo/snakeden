import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Den } from "../../core/den.ts";
import { newHomeKey, tokenHash, tokenOf } from "../../core/home-key.ts";
import { type LoginSecret, loginMark } from "../../core/login-secret.ts";
import { LiveState } from "../../core/state.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import type { HomeLayout } from "../../core/types.ts";
import { whyClosedAtHome } from "./closed.ts";
import { HomeSide } from "./home-side.ts";
import { MainSide } from "./main-side.ts";
import type { SharedWithHome } from "./shared.ts";

const tile = (number: number) => number.toString(16).padStart(32, "0");
const login: LoginSecret = {
  sessions: "sessions",
  password: "password",
  keys: "keys",
};
const layout: HomeLayout = {
  revision: 3,
  sections: [{ name: "Living room", tiles: [tile(1)] }],
};
const links = [
  {
    id: tile(9),
    name: "Router",
    url: "https://router.example.com/admin",
  },
  {
    id: tile(10),
    name: "Media",
    url: "https://media.example.com/library",
  },
];
const linkedLayout: HomeLayout = {
  revision: 5,
  sections: [{ name: "Living room", tiles: [tile(1)] }],
  links,
};
const baseShared = (extra: Partial<SharedWithHome> = {}): SharedWithHome => ({
  login,
  push: {
    keys: { publicKey: "", privateKey: "" },
    devices: [],
    muted: [],
  },
  keys: [],
  machines: [],
  ...extra,
});

test("the home den applies the cached layout while the main den is away, and follows reset and legacy data", () => {
  const folder = mkdtempSync(join(tmpdir(), "home-layout-"));
  try {
    writeFileSync(
      join(folder, "shared.json"),
      JSON.stringify(baseShared({ name: "Sam", home: linkedLayout })),
    );
    const state = new LiveState([], []);
    const side = new HomeSide({
      folder,
      mainUrl: "http://127.0.0.1:1",
      key: newHomeKey(),
      isOutsideThere: async () => true,
    });
    const stopped = new AbortController();
    stopped.abort();
    side.start(
      {
        care: { follow() {} },
        keys: { replace() {} },
        passkeys: { replace() {} },
        notifications: { takeOver() {}, push: { replace() {} } },
        den: { state } as unknown as Den,
        endSessions() {},
      } as never,
      stopped.signal,
    );
    expect(state.read().profile).toMatchObject({
      name: "Sam",
      home: linkedLayout,
    });

    expect(state.read().bookmarks.map(({ linkId }) => linkId)).toEqual(
      links.map(({ id }) => id),
    );
    const receive = (json: string) =>
      (
        side as unknown as {
          receive(json: string): void;
        }
      ).receive(json);

    const renamed = [{ ...links[0]!, name: "New name" }];
    receive(
      JSON.stringify(
        baseShared({ home: { ...linkedLayout, revision: 6, links: renamed } }),
      ),
    );
    expect(state.read().bookmarks.map(({ name }) => name)).toEqual([
      "New name",
    ]);
    receive(
      JSON.stringify(
        baseShared({
          name: "Sam B",
          home: { revision: 4, sections: null },
        }),
      ),
    );
    expect(state.read().profile.name).toBe("Sam B");
    expect(state.read().profile.home).toEqual({ revision: 4, sections: null });
    const saved = JSON.parse(
      readFileSync(join(folder, "shared.json"), "utf8"),
    ) as SharedWithHome;
    expect(saved.home).toEqual({ revision: 4, sections: null });
    expect(state.read().bookmarks).toEqual([]);

    receive(JSON.stringify(baseShared({ name: "Sam B" })));
    expect(state.read().profile.name).toBe("Sam B");
    expect(state.read().profile.home).toBeUndefined();

    // A shared file from before layouts existed still opens the home den.
    const legacyFolder = mkdtempSync(join(tmpdir(), "home-layout-legacy-"));
    try {
      writeFileSync(
        join(legacyFolder, "shared.json"),
        JSON.stringify(baseShared({ name: "Legacy Sam" })),
      );
      const legacyState = new LiveState([], []);
      const legacySide = new HomeSide({
        folder: legacyFolder,
        mainUrl: "http://127.0.0.1:1",
        key: newHomeKey(),
        isOutsideThere: async () => true,
      });
      legacySide.start(
        {
          care: { follow() {} },
          keys: { replace() {} },
          passkeys: { replace() {} },
          notifications: { takeOver() {}, push: { replace() {} } },
          den: { state: legacyState } as unknown as Den,
          endSessions() {},
        } as never,
        stopped.signal,
      );
      expect(legacyState.read().profile.name).toBe("Legacy Sam");
      expect(legacyState.read().profile.home).toBeUndefined();
    } finally {
      rmSync(legacyFolder, { recursive: true, force: true });
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("the main den shares the layout and its reset, and leaves out a missing one", async () => {
  const database = openTestDatabase();
  const state = new LiveState([{ id: "home", name: "Home" }], []);
  state.setProfile({ name: "Sam", home: layout });
  const key = newHomeKey();
  const token = tokenOf(key);
  const saved = {
    appId: "home/home-den",
    machineId: "home",
    url: "http://localhost:1234",
    publicKey: key.publicKey,
    tokenHash: tokenHash(token),
    login: loginMark(login),
    hasAnswered: true,
    without: [],
  };
  database
    .query("INSERT INTO preferences VALUES (?, ?)")
    .run("home-den", JSON.stringify(saved));
  const care = {
    whenRemoved() {},
    ownMachine: () => "main",
    trusted: () => [],
    trustHome() {},
  };
  const main = new MainSide({
    database,
    care: care as never,
    den: { state } as unknown as Den,
    login,
    read: () => ({
      push: {
        keys: { publicKey: "", privateKey: "" },
        devices: [],
        muted: [],
      },
      keys: [],
      passkeys: [],
      name: state.read().profile.name,
      home: state.read().profile.home,
    }),
    lockOut() {},
    timing: { lookMs: 10, silentMs: 1000 },
  });
  const stopping = new AbortController();
  main.start(stopping.signal);
  try {
    const api = main.api();
    const response = await api["/api/home-den/shared"]!.GET!(
      new Request("http://den/api/home-den/shared", {
        headers: { authorization: `Bearer ${token}` },
      }),
      undefined as never,
    );
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let rest = "";
    const nextShared = async (): Promise<SharedWithHome> => {
      for (;;) {
        const event = /event: shared\ndata: (.*)\n\n/.exec(rest);
        if (event) {
          rest = rest.slice(event.index + event[0].length);
          return JSON.parse(event[1]!) as SharedWithHome;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("The shared stream ended.");
        rest += decoder.decode(value, { stream: true });
      }
    };
    expect(await nextShared()).toMatchObject({ name: "Sam", home: layout });

    state.setProfile({ name: "Sam", home: linkedLayout });
    expect(await nextShared()).toMatchObject({
      name: "Sam",
      home: linkedLayout,
    });

    const reset = { revision: 6, sections: null, links };
    state.setProfile({ name: "Sam", home: reset });
    expect(await nextShared()).toMatchObject({
      name: "Sam",
      home: reset,
    });

    state.setProfile({ name: "Sam" });
    const withoutHome = await nextShared();
    expect(withoutHome.name).toBe("Sam");
    expect(withoutHome.home).toBeUndefined();
    await reader.cancel();
  } finally {
    stopping.abort();
  }
});

test("the home den can't edit the profile or its layout itself", () => {
  const closed = whyClosedAtHome("https://main.example.com");
  expect(closed("POST", "/api/profile")).toContain(
    "The home den can't do that.",
  );
  expect(closed("POST", "/api/profile/home")).toContain(
    "The home den can't do that.",
  );
  expect(closed("GET", "/api/profile/home")).toBeUndefined();
});
