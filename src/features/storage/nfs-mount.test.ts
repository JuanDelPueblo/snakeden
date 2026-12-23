import { expect, test } from "bun:test";
import { isTailscale, nfsMount } from "./nfs-mount.ts";

test("a folder is opened once, and for good on a desktop or a server", () => {
  const { once, desktop, server } = nfsMount({
    ...{ address: "192.0.2.10", path: "/mnt/tank/photos" },
  });
  expect(once).toBe(
    "sudo mkdir -p /mnt/photos && sudo mount -t nfs4 192.0.2.10:/mnt/tank/photos /mnt/photos",
  );
  expect(desktop).toBe(
    "192.0.2.10:/mnt/tank/photos /mnt/photos nfs4 _netdev,nofail,x-systemd.automount,x-systemd.idle-timeout=10min,x-systemd.mount-timeout=10s,softerr,timeo=50,retrans=2 0 0",
  );
  expect(server).toBe(
    "192.0.2.10:/mnt/tank/photos /mnt/photos nfs4 _netdev,nofail,x-systemd.automount,x-systemd.mount-timeout=30s,hard 0 0",
  );
});

test("odd names and version 6 stay one word", async () => {
  const path = "/mnt/tank/Sam's films (new) $HOME";
  const { once, desktop } = nfsMount({ address: "2001:db8::7", path });
  expect(desktop.split(" ")).toHaveLength(6);
  expect(desktop).toStartWith(
    "[2001:db8::7]:/mnt/tank/Sam's\\040films\\040(new)\\040$HOME /mnt/sam-s-films-new-home nfs4",
  );
  // The shell gives the same text to the program.
  const [, mount] = once.split("&& sudo mount -t nfs4 ");
  const shell = Bun.spawnSync(["sh", "-c", `printf '%s\\n' ${mount}`]);
  expect(shell.stdout.toString()).toBe(
    `[2001:db8::7]:${path}\n/mnt/sam-s-films-new-home\n`,
  );
  expect(nfsMount({ address: "a", path: "/mnt/tank/$" }).once).toContain(
    " /mnt/share",
  );
});

test("addresses of Tailscale are known", () => {
  for (const one of ["100.64.0.1", "100.127.9.9", "fd7a:115c:a1e0::5"]) {
    expect(isTailscale(one)).toBeTrue();
  }
  for (const one of ["100.63.0.1", "100.128.0.1", "192.0.2.64"]) {
    expect(isTailscale(one)).toBeFalse();
  }
});
