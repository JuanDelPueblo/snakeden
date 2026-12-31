import { afterEach, beforeEach, expect, test } from "bun:test";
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
import type { Opening } from "../../config/openings.ts";
import { readOpenPort } from "../../config/ports.ts";
import type { Run } from "../run.ts";
import {
  AppOpenings,
  appRulesFile,
  checkHostRules,
  hostRules,
  hostRulesFile,
  readSshPorts,
  readTailscalePort,
} from "./debian-firewall.ts";
import { type Paths, systemPaths } from "./files.ts";

let root: string;
let paths: Paths;
let calls: string[];
let refused: string | undefined;
let routes: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "debian-firewall-"));
  paths = { ...systemPaths, etc: join(root, "etc"), data: join(root, "data") };
  [calls, refused, routes] = [[], undefined, "[]"];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const run: Run = async (command) => {
  const said = command.join(" ");
  calls.push(said);
  if (refused && said.includes(refused)) {
    return { code: 1, out: "", error: "Error: syntax error" };
  }
  return { code: 0, out: command[0] === "ip" ? routes : "", error: "" };
};
const ports = (...texts: string[]) => texts.map((one) => readOpenPort(one)!);
const want = (open: ReturnType<typeof ports>) => ({
  ...{ ports: open, shares: [], exports: [] },
});
const values = { sshPorts: [22], tailscalePort: 41641 };

test("the same settings always make the same rules", () => {
  const rules = hostRules(want(ports("53/udp", "8000-8010/tcp")), values);
  expect(rules).toContain(
    "    meta l4proto udp ct original proto-dst 53 accept\n    meta l4proto tcp ct original proto-dst 8000-8010 accept\n    jump apps\n",
  );
  expect(rules).toContain("    tcp dport { 22 } accept\n");
  expect(rules).toContain("policy drop;");
  // Nothing else on the machine is emptied.
  expect(rules).not.toContain("flush");
  expect(rules.match(/^delete table .*$/gm)).toEqual([
    "delete table inet snakeden_host",
  ]);
  const swapped = { ...values, sshPorts: [2222, 22, 2222] };
  expect(hostRules(want([]), swapped)).toBe(
    hostRules(want([]), { ...values, sshPorts: [22, 2222] }),
  );
  expect(hostRules(want([]), { ...values, sshPorts: [] })).not.toContain(
    "tcp dport",
  );
});

test("shares and NFS are open for their clients, and only there", () => {
  const share = {
    ...{ name: "Photos", path: "/mnt/tank/photos", users: ["sam"] },
    writable: true as const,
  };
  const rules = hostRules(
    {
      ports: [],
      shares: [
        { ...share, clients: [] },
        { ...share, clients: ["2001:db8::/64"] },
      ],
      exports: [
        {
          ...{ path: "/mnt/tank/code", client: "198.51.100.7" },
          user: "sam",
        },
      ],
      network: {
        ...{ address: "192.0.2.10/24", gateway: "192.0.2.1", dns: [] },
        nicOffload: true,
      },
    },
    values,
  );
  const [, input = "", forward = ""] =
    /chain input \{(.*?)\n {2}\}.*chain forward \{(.*?)\n {2}\}/s.exec(rules)!;
  expect(input).toContain(`    ip saddr 192.0.2.0/24 tcp dport 445 accept
    ip6 saddr 2001:db8::/64 tcp dport 445 accept
    ip saddr 198.51.100.7 tcp dport 2049 accept
    jump open`);
  expect(forward).not.toContain("saddr");
});

test("Tailscale's port is the one that it uses", () => {
  expect(readTailscalePort(paths.etc)).toBe(41641);
  mkdirSync(join(paths.etc, "default"), { recursive: true });
  const write = (text: string) =>
    writeFileSync(join(paths.etc, "default/tailscaled"), text);
  write('# PORT="1"\nPORT="4000"\nFLAGS=""\n');
  expect(readTailscalePort(paths.etc)).toBe(4000);
  write('PORT="0"\n');
  expect(readTailscalePort(paths.etc)).toBeUndefined();
});

test("SSH is where sshd listens, and not where its settings only say so", () => {
  const read = (answers: Record<string, string>) =>
    readSshPorts(([name]) => answers[name!]);
  const settings = "port 22\nlistenaddress [::]:22\nlistenaddress 0.0.0.0:22\n";
  const listening = `LISTEN 0 128 0.0.0.0:2222 0.0.0.0:* users:(("sshd",pid=7,fd=6))
LISTEN 0 128 127.0.0.1:9000 0.0.0.0:* users:(("sshd-session",pid=8,fd=6))
LISTEN 0 128 [::]:80 [::]:* users:(("nginx",pid=9,fd=6))`;
  // Somebody has written another port, and SSH hasn't started again yet.
  expect(read({ "/usr/sbin/sshd": settings, ss: listening })).toEqual([
    22, 2222,
  ]);
  const socket = `Listen=[::]:2200 (Stream)
Listen=0.0.0.0:2201 (Stream)
ActiveState=active

ActiveState=inactive
Listen=[::]:9 (Stream)
`;
  expect(read({ "/usr/sbin/sshd": settings, systemctl: socket })).toEqual([
    2200, 2201,
  ]);
  expect(read({})).toEqual([]);
});

test("rules of somebody else stay, and a card that would stay open is named", async () => {
  await checkHostRules("rules", run, paths);
  routes = '[{"dev":"br-lan"}]';
  await expect(checkHostRules("rules", run, paths)).rejects.toThrow("br-lan");
  routes = '[{"dev":"br0"}]';
  await checkHostRules("rules", run, paths);
  refused = "nft --check";
  await expect(checkHostRules("rules", run, paths)).rejects.toThrow(
    "nft says: Error: syntax error",
  );
  mkdirSync(join(paths.etc, "nftables.d"), { recursive: true });
  writeFileSync(hostRulesFile(paths.etc), "table inet mine {}\n");
  await expect(checkHostRules("rules", run, paths)).rejects.toThrow(
    "Somebody has written",
  );
});

const opening = (port: number): Opening => ({
  ...{ from: port, to: port, protocol: "tcp" },
});
const rights = (...openings: Opening[]) => ({
  ...{ openings, closings: [], waysOut: [] },
});

test("apps open the firewall of the machine only while there is one", async () => {
  const apps = new AppOpenings(run, paths);
  const firewall = apps.around({
    allow: async (app) => void calls.push(`inner ${app}`),
  });
  await firewall.allow("wiki", rights(opening(80)));
  expect(calls).toEqual(["inner wiki"]);
  expect(existsSync(appRulesFile(paths.etc))).toBe(false);

  apps.write();
  writeFileSync(hostRulesFile(paths.etc), "rules");
  const rule = (port: number) =>
    `add rule inet snakeden_host apps meta l4proto tcp ct original proto-dst ${port} accept\n`;
  expect(readFileSync(appRulesFile(paths.etc), "utf8")).toEndWith(
    `# wiki\n${rule(80)}`,
  );
  await firewall.allow("dns", rights(opening(53)));
  const load = `nft --file ${hostRulesFile(paths.etc)}`;
  expect(calls.slice(1)).toEqual(["inner dns", load]);
  // The same again changes nothing.
  await firewall.allow("dns", rights(opening(53)));
  expect(calls.slice(3)).toEqual(["inner dns"]);
  // What closes something comes first.
  await firewall.allow("dns", rights());
  expect(calls.slice(4)).toEqual([load, "inner dns"]);
  expect(readFileSync(appRulesFile(paths.etc), "utf8")).not.toContain("dns");

  // The rules of the machine are gone on trial. An undo needs what apps have open by then.
  rmSync(hostRulesFile(paths.etc));
  calls = [];
  await firewall.allow("dns", rights(opening(53)));
  expect(calls).toEqual(["inner dns"]);
  expect(readFileSync(appRulesFile(paths.etc), "utf8")).toContain(rule(53));
  apps.tidy();
  expect(existsSync(appRulesFile(paths.etc))).toBe(false);
});

test("the file doesn't say what the firewall doesn't do", async () => {
  const apps = new AppOpenings(run, paths);
  const firewall = apps.around({ allow: async () => {} });
  await firewall.allow("wiki", rights(opening(80)));
  apps.write();
  writeFileSync(hostRulesFile(paths.etc), "rules");
  const before = readFileSync(appRulesFile(paths.etc), "utf8");
  refused = "nft --file";
  await expect(firewall.allow("dns", rights(opening(53)))).rejects.toThrow(
    "doesn't take the ports",
  );
  expect(readFileSync(appRulesFile(paths.etc), "utf8")).toBe(before);
});
