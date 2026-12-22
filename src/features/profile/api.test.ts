import { expect, test } from "bun:test";
import type { Den } from "../../core/den.ts";
import { LiveState } from "../../core/state.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import { profileApi } from "./api.ts";

test("the name is kept over a restart, and an empty one takes it away", async () => {
  const database = openTestDatabase();
  const start = () => {
    const state = new LiveState([], []);
    const api = profileApi(database)({ state } as Den);
    const save = async (name: unknown) =>
      api["/api/profile"]!.POST!(
        new Request("http://den/api/profile", {
          method: "POST",
          body: JSON.stringify({ name }),
        }),
        undefined as never,
      );
    return { save, name: () => state.read().profile.name };
  };
  const first = start();
  expect(first.name()).toBeUndefined();
  await first.save("  Ana   María ");
  expect(first.name()).toBe("Ana María");
  expect(start().name()).toBe("Ana María");

  await expect(first.save("x".repeat(41))).rejects.toThrow("too long");
  await expect(first.save(7)).rejects.toThrow("isn't valid");
  expect(first.name()).toBe("Ana María");

  await first.save(" ");
  expect(first.name()).toBeUndefined();
  expect(start().name()).toBeUndefined();
});
