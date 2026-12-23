import { asData, asList, type Data, isData } from "./data.ts";

/** At the top of a Compose file. Names with "x-" in front are for people. */
const topKeys = [
  ...["configs", "include", "name", "networks", "secrets", "services"],
  ...["version", "volumes"],
];

/**
 * What a service may have. Compose learns new keys, and some of them run programs of the machine as root
 * or lead around these checks. So whatever isn't here is refused until somebody has looked at it.
 */
const serviceKeys = [
  ...["annotations", "attach", "blkio_config", "build", "cap_add", "cap_drop"],
  ...["cgroup", "command", "configs", "container_name", "cpu_count"],
  ...["cpu_percent", "cpu_period", "cpu_quota", "cpu_rt_period"],
  ...["cpu_rt_runtime", "cpu_shares", "cpus", "cpuset", "depends_on"],
  ...["deploy", "device_cgroup_rules", "devices", "dns", "dns_opt"],
  ...["dns_search", "domainname", "entrypoint", "env_file", "environment"],
  ...["expose", "extends", "extra_hosts", "gpus", "group_add"],
  ...["healthcheck", "hostname", "image", "init", "ipc", "labels", "links"],
  ...["logging", "mac_address", "mem_limit", "mem_reservation"],
  ...["mem_swappiness", "memswap_limit", "network_mode", "networks"],
  ...["oom_kill_disable", "oom_score_adj", "pid", "pids_limit", "platform"],
  ...["ports", "post_start", "pre_stop", "privileged", "profiles"],
  ...["pull_policy", "read_only", "restart", "runtime", "scale", "secrets"],
  ...["security_opt", "shm_size", "stdin_open", "stop_grace_period"],
  ...["stop_signal", "storage_opt", "sysctls", "tmpfs", "tty", "ulimits"],
  ...["use_api_socket", "user", "userns_mode", "uts", "volumes"],
  "working_dir",
];

const isUnknown = (known: string[]) => (key: string) =>
  !known.includes(key) && !key.startsWith("x-");
export const unknownTopKeys = (keys: string[]) =>
  keys.filter(isUnknown(topKeys));
export const unknownServiceKeys = (keys: string[]) =>
  keys.filter(isUnknown(serviceKeys));

/** With these, a container still only reaches what is its own. The first two lines are Docker's default. */
const harmlessCapabilities = [
  ...["AUDIT_WRITE", "CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL"],
  ...["MKNOD", "NET_BIND_SERVICE", "NET_RAW", "SETFCAP", "SETGID", "SETPCAP"],
  ...["SETUID", "SYS_CHROOT", "BLOCK_SUSPEND", "IPC_LOCK", "IPC_OWNER"],
  ...["LEASE", "NET_ADMIN", "NET_BROADCAST", "SYS_NICE", "SYS_PTRACE"],
  ...["SYS_RESOURCE", "WAKE_ALARM"],
];

/** Graphics, sound, sticks, cameras and the like. A disk would lead to everything on it. */
const harmlessDevices =
  /^\/dev\/(accel|apex_\d+|bus\/usb|cec\d+|dri|dvb|fuse|gpiochip\d+|gpiomem|hidraw\d+|hwrng|i2c-\d+|input|kfd|kvm|media\d+|net\/tun|nvidia[\w-]*|serial|shm|snd|spidev[\d.]+|tty(ACM|AMA|S|USB)\d+|uinput|vchiq|video\d+)(\/|$)/;

export const isHarmlessDevice = (path: string) => harmlessDevices.test(path);

/** What about a service would let it out of its container, in words that go into a sentence. */
export function powersOf(service: Data): { key: string; what: string }[] {
  const found: { key: string; what: string }[] = [];
  const add = (key: string, what: string) => found.push({ key, what });
  const text = (key: string) => String(service[key] ?? "");

  if (isOn(service.privileged)) add("privileged", "has all rights");
  const isInHostNetwork = service.network_mode === "host";
  for (const one of asList(service.cap_add).map(String)) {
    const name = one.toUpperCase().replace(/^CAP_/, "");
    const isHarmless =
      harmlessCapabilities.includes(name) &&
      !(isInHostNetwork && name === "NET_ADMIN");
    if (!isHarmless) add("cap_add", `has the right ${one}`);
  }
  for (const key of ["pid", "ipc", "uts", "userns_mode", "cgroup"]) {
    if (/^host$|\$/.test(text(key)))
      add(key, `shares "${key}" with the machine`);
  }
  for (const option of asList(service.security_opt).map(String)) {
    const isHarmless =
      /^(no-new-privileges|label|seccomp[=:]unconfined$|apparmor)/.test(option);
    if (!isHarmless) add("security_opt", `has the option ${option}`);
  }
  for (const entry of asList(service.devices)) {
    const source = isData(entry)
      ? String(entry.source)
      : String(entry).split(":")[0]!;
    // Names such as "nvidia.com/gpu=all" are from a list that the machine has.
    if (!source.startsWith("/") && /^[\w.-]+\/[\w.-]+=/.test(String(entry)))
      continue;
    if (!isHarmlessDevice(source)) add("devices", `uses ${source}`);
  }
  if (asList(service.device_cgroup_rules).length > 0) {
    add("device_cgroup_rules", "chooses its own rights for devices");
  }
  for (const key of ["post_start", "pre_stop"]) {
    if (asList(service[key]).some((one) => isOn(asData(one).privileged))) {
      add(key, "runs a command with all rights");
    }
  }
  return found;
}

/** Also a variable, because nobody knows what it will be. */
const isOn = (value: unknown) =>
  value !== undefined && value !== false && value !== "false";

/** Keys with which a service would take something from a container of another app. */
export const borrowingKeys = (service: Data): string[] =>
  ["network_mode", "pid", "ipc"].filter((key) =>
    /^container:|\$/.test(String(service[key] ?? "")),
  );
