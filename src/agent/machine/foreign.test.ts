import { expect, test } from "bun:test";
import { foreignSettings } from "./foreign.ts";

test("nothing in machine.toml changes a machine with another system", async () => {
  const toml = 'pools = ["tank"]\n[ups]\nshutdown_after = 300\n';
  const settings = foreignSettings(async () => ({ toml }));
  expect(await settings.look()).toMatchObject({ changes: [], problems: [] });
  expect(await settings.recover()).toEqual({ done: [], failed: [] });
  expect(await settings.state()).toEqual({
    ...{ missingPools: [], shares: [], exports: [], snapshots: [] },
    ...{ vms: [], news: [] },
  });
  await expect(settings.apply("nothing")).rejects.toThrow("only runs the apps");
  await expect(settings.controlVm("dev", "stop")).rejects.toThrow(
    "only runs the apps",
  );
});

test("settings for Debian say that they do nothing here", async () => {
  const toml = `packages = ["restic"]
[updates]
automatic = "security"
[ssh]
root_login = false
[firewall]
incoming = "closed"
`;
  const settings = foreignSettings(async () => ({ toml }));
  const { changes, problems } = await settings.look();
  expect(changes).toEqual([]);
  expect(problems.map(({ text }) => text)).toEqual(
    ["packages", "[updates]", "[ssh]", "[firewall]"].map(
      (name) =>
        `${name} in machine.toml only works on a machine with Debian. Remove it.`,
    ),
  );
  await expect(settings.keep()).rejects.toThrow("only runs the apps");
});
