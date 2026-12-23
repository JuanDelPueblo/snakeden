/** How a Linux computer opens a folder over NFS. */
export type NfsMount = {
  /** Opens the folder until the next restart. */
  once: string;
  /** Lines for /etc/fstab, which open the folder when somebody needs it. */
  desktop: string;
  server: string;
  /** Reads the changed file, and makes the folder ready. */
  afterwards: string;
};

/** Nothing waits for the network at the start, and the folder opens when somebody looks into it. */
const always = ["_netdev", "nofail", "x-systemd.automount"];
/**
 * Without the server, a program on a desktop gets an error after half a minute, and doesn't hang for ever.
 * The folder closes when nobody uses it, so a laptop can leave the house.
 */
const forDesktop = [
  ...["x-systemd.idle-timeout=10min", "x-systemd.mount-timeout=10s"],
  ...["softerr", "timeo=50", "retrans=2"],
];
/** Programs on a server wait until the folder is back, so that no file is only half saved. */
const forServer = ["x-systemd.mount-timeout=30s", "hard"];

export function nfsMount({
  address,
  path,
}: {
  address: string;
  path: string;
}): NfsMount {
  const name = path
    .split("/")
    .at(-1)!
    .toLowerCase()
    .replace(/[^\p{L}\p{N}.-]+/gu, "-")
    .replace(/^[-.]+|-+$/g, "");
  const place = `/mnt/${name || "share"}`;
  const from = `${address.includes(":") ? `[${address}]` : address}:${path}`;
  const line = (options: string[]) =>
    [
      ...[escaped(from), place, "nfs4", [...always, ...options].join(",")],
      ...["0", "0"],
    ].join(" ");
  return {
    once: `sudo mkdir -p ${place} && sudo mount -t nfs4 ${quoted(from)} ${place}`,
    ...{ desktop: line(forDesktop), server: line(forServer) },
    afterwards:
      "sudo systemctl daemon-reload && sudo systemctl restart remote-fs.target",
  };
}

/** For a shell. */
const quoted = (text: string) =>
  /^[\w@%+=:,./[\]-]+$/.test(text) && !text.includes("[")
    ? text
    : `'${text.replaceAll("'", "'\\''")}'`;

/** fstab(5) separates by spaces. */
const escaped = (text: string) =>
  text.replaceAll(" ", "\\040").replaceAll("#", "\\043");

/** Whether an address belongs to Tailscale. */
export const isTailscale = (client: string) =>
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(client) ||
  /^fd7a:115c:a1e0:/i.test(client);
