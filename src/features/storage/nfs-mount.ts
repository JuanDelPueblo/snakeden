/** How a Linux computer opens a folder over NFS. */
export type NfsMount = {
  /** Opens the folder until the next restart. */
  once: string;
  /** Lines for /etc/fstab, which open the folder when somebody needs it. */
  desktop: string;
  server: string;
  /**
   * Reads the changed file, and makes the folder ready. What `once` has opened has to go first, because
   * systemd refuses to look after a folder that is open already.
   */
  afterwards: string;
};

/** Nothing waits for the network at the start, and the folder opens when somebody looks into it. */
const always = ["_netdev", "nofail", "x-systemd.automount"];
/**
 * Without the server, a program on a desktop gets an error and doesn't hang for ever. The first one waits
 * about 100 seconds and the others up to a minute, on Linux 6.8 and 7.0. "softerr" sounds the same, but
 * with NFS 4 a program can still wait without an end.
 * The folder closes when nobody uses it, so a laptop can leave the house.
 */
const givesUp = ["soft", "timeo=50", "retrans=2"];
const forDesktop = [
  ...["x-systemd.idle-timeout=10min", "x-systemd.mount-timeout=10s"],
  ...givesUp,
];
/** Programs on a server wait until the folder is back, so that no file is only half saved. */
const forServer = ["x-systemd.mount-timeout=30s", "hard"];

export function nfsMount({
  address,
  path,
  others = [],
}: {
  address: string;
  path: string;
  /** The other folders over NFS. Two with one name need two places. */
  others?: string[];
}): NfsMount {
  const isTaken = others.some(
    (one) => one !== path && nameOf(one) === nameOf(path),
  );
  const pool = path.split("/")[2] ?? "";
  const place = `/mnt/${isTaken ? `${plain(pool)}-` : ""}${nameOf(path)}`;
  const from = `${address.includes(":") ? `[${address}]` : address}:${path}`;
  const line = (options: string[]) =>
    [
      ...[escaped(from), place, "nfs4", [...always, ...options].join(",")],
      ...["0", "0"],
    ].join(" ");
  return {
    once: `sudo mkdir -p ${place} && sudo mount -t nfs4 -o ${givesUp.join(",")} ${quoted(from)} ${place}`,
    ...{ desktop: line(forDesktop), server: line(forServer) },
    afterwards: `sudo umount -q ${place}; sudo systemctl daemon-reload && sudo systemctl restart "$(systemd-escape -p --suffix=automount ${place})"`,
  };
}

/** A name that needs no quotes anywhere. */
const plain = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}.-]+/gu, "-")
    .replace(/^[-.]+|-+$/g, "");
const nameOf = (path: string) => plain(path.split("/").at(-1)!) || "share";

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
