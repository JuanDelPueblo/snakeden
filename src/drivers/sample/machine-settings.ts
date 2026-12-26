import {
  gitFile,
  type MachinesDriver,
  Problem,
  type Progress,
} from "../../core/drivers.ts";
import { Queue } from "../../agent/apps/queue.ts";
import { contentId } from "../../core/content-id.ts";
import type { Share, Vm } from "../../core/types.ts";
import { read } from "../../config/change-machine.ts";
import { describeDiskSize } from "../../config/disk-size.ts";
import { exportClients, writersOf } from "../../config/machine.ts";
import { findImage } from "../../config/vm-images.ts";
import { seal } from "./files.ts";
import { home, type Homelab } from "./homelab.ts";
import type { Wait } from "./index.ts";

const GiB = 2 ** 30;
const nameOf = (machineId: string, file: string) =>
  gitFile("example/homelab", "main", `${machineId}/${file}`);
export const machineFile = (machineId: string) =>
  nameOf(machineId, "machine.toml");

/** What Git has for the pretend server, written by a person. */
export const sampleSettings = `# The server in the living room
pools = ["fast", "tank"]

[network]
address = "192.0.2.10/24" # The router knows it too.
gateway = "192.0.2.1"
dns = ["192.0.2.1"]
bridge = "br0"

[[group]]
name = "family"
gid = 1100

[[user]]
name = "sam"
uid = 1101
groups = ["family"]

[[user]]
name = "ada"
uid = 1102
groups = ["family"]

[[user]]
name = "kids"
uid = 1103
groups = ["family"]

[[share]]
name = "Photos"
path = "/mnt/tank/photos"
users = ["sam", "ada"]
writable = true

[[share]]
name = "Films"
path = "/mnt/tank/media/films"
users = ["sam", "ada", "kids"]
writable = ["sam", "ada"]

# The scanner in the hall
[[share]]
name = "Scans"
path = "/mnt/tank/scans"
users = ["sam"]
writable = true

[[export]]
path = "/mnt/fast/projects"
client = "192.0.2.20"
user = "sam"

[[vm]]
name = "home-assistant"
cpus = 2
memory = "4GiB"
disk = "fast/vms/home-assistant"
size = "32GiB"
mac = "02:00:00:00:00:01"

[[vm]]
name = "windows-11"
cpus = 4
memory = "8GiB"
disk = "fast/vms/windows-11"
mac = "02:00:00:00:00:02"
autostart = false

[[vm]]
name = "linux-test"
cpus = 2
memory = "2GiB"
disk = "fast/vms/linux-test"
size = "16GB"
iso = "/mnt/tank/isos/debian-13-netinst.iso"
mac = "02:00:00:00:00:03"
autostart = false

[[vm]]
name = "old-accounting"
cpus = 1
memory = "2GiB"
disk = "fast/vms/old-accounting"
size = "20GB"
mac = "02:00:00:00:00:04"
autostart = false

[[backup.target]]
name = "Google Drive"
kind = "rclone"
path = "drive:backups/home-server"
schedule = "0 3 * * *"

[[backup.target]]
name = "USB disk"
kind = "disk"
uuid = "6A3F-91C2"
every = "30d"

[[backup.folder]]
path = "/mnt/tank/photos"
to = ["USB disk"]

[[backup.vm]]
name = "home-assistant"
to = "tank/vms"
schedule = "0 4 * * *"
keep = 7
`;
export const samplePasswords = (machineId: string) =>
  [
    nameOf(machineId, "secrets.env"),
    seal({
      ...{ SHARE_PASSWORD_SAM: "a", SHARE_PASSWORD_ADA: "b" },
      SHARE_PASSWORD_KIDS: "c",
    }),
  ] as const;

type Methods = Omit<MachinesDriver, "id" | "name" | "run">;

/** Changes the pretend server as its settings in the pretend Git say. */
export function sampleMachine(
  homelab: Homelab,
  wait: Wait,
  show: () => void,
  refreshBackups: (text: string) => void = () => {},
): Methods {
  /** The folders that were made since the start. */
  const made = new Set<string>();
  const changes = new Queue();
  const savedStates = new Map<string, Vm["states"]>();

  async function apply(text: string, progress: Progress): Promise<void> {
    const found = read(text);
    if ("mistake" in found) throw new Problem(found.mistake, 409);
    const { vms, shares, exports } = found.machine;
    const idOf = (name: string) => `${home}/${name}`;
    for (const vm of vms) {
      homelab.knownDisks.add(vm.disk);
      const now = homelab.vms.find(({ id }) => id === idOf(vm.name));
      const settings = {
        ...{ cpus: vm.cpus, memoryBytes: (vm.memory / 1024) * GiB },
        startsWithMachine: vm.autostart,
        disk: vm.disk,
      };
      if (now) {
        const isDifferent =
          now.cpus !== settings.cpus ||
          now.memoryBytes !== settings.memoryBytes;
        if (now.disk && now.disk !== settings.disk) {
          const wasRunning = now.state === "running";
          if (wasRunning) {
            progress.step(`Shutting down ${now.name}`);
            await wait(700);
            now.state = "stopped";
            show();
          }
          savedStates.set(now.disk, now.states);
          progress.step(`Switching to ${settings.disk}`);
          await wait(600);
          now.states = savedStates.get(settings.disk) ?? [];
          if (wasRunning) {
            progress.step(`Starting ${now.name}`);
            await wait(700);
            now.state = "running";
          }
        } else if (isDifferent) {
          progress.step(`Changing ${vm.name}`);
          await wait(1500);
        }
        Object.assign(now, settings);
        show();
        continue;
      }
      const image = findImage(vm.image);
      if (image) {
        progress.step(`Downloading ${image.name}`);
        await wait(3000);
      }
      progress.step(`Making a disk with ${describeDiskSize(vm.size ?? 0)}`);
      await wait(1500);
      const added: Vm = {
        ...{ id: idOf(vm.name), machineId: home, name: vm.name },
        ...{ state: "running", actions: [], states: [], ...settings },
      };
      homelab.vms = [...homelab.vms, added];
      show();
      if (image) {
        void wait(4000).then(() => {
          added.address = "192.0.2.77";
          show();
        });
      }
    }
    const names = new Set(vms.map(({ name }) => idOf(name)));
    const gone = homelab.vms.filter(({ id }) => !names.has(id));
    for (const { name } of gone) {
      progress.step(`Shutting down ${name}`);
      await wait(2000);
    }
    homelab.vms = homelab.vms.filter(({ id }) => names.has(id));

    const all: Share[] = [
      ...shares.map(({ name, path, users, writable }) => ({
        ...{ id: idOf(`share ${name}`), machineId: home, name, path },
        ...{ clients: users, writers: writersOf({ users, writable }) },
      })),
      ...exports.map((one) => {
        const [{ path, isReadOnly }, clients] = [one, exportClients(one)];
        return {
          id: idOf(`export ${[path, ...clients].join(" ")}`),
          ...{ machineId: home, path, clients },
          writers: isReadOnly ? [] : clients,
        };
      }),
    ];
    const old = new Map(homelab.shares.map((one) => [one.id, one]));
    // The sample and Git list the same properties in different orders.
    const access = ({ id, path, clients, writers }: Share) => [
      id,
      path,
      clients,
      writers,
    ];
    const isChanged =
      JSON.stringify(all.map(access)) !==
      JSON.stringify(homelab.shares.map(access));
    if (isChanged) {
      progress.step("Changing the shares");
      await wait(1000);
    }
    homelab.shares = all.map((one) => {
      const { path, problem } = old.get(one.id) ?? {};
      return problem && path === one.path ? { ...one, problem } : one;
    });
    for (const { path } of all) made.add(path);
    show();
    refreshBackups(text);
  }

  function find(id: string): Vm {
    const vm = homelab.vms.find((one) => one.id === id);
    if (!vm) throw new Problem("This VM doesn't exist anymore.", 404);
    return vm;
  }
  function save(vm: Vm, isBeforeUndo?: true) {
    // Two can be saved in one second.
    const last = Date.parse(vm.states?.[0]?.at ?? "") || 0;
    const at = new Date(Math.max(Date.now(), last + 1000)).toISOString();
    const id = at.replace(/[-:]|\.\d+/g, "");
    const state = { id, at, ...(isBeforeUndo && { isBeforeUndo }) };
    vm.states = [state, ...(vm.states ?? [])];
    show();
  }

  return {
    hasMachine: (id) => id === home && homelab.machineFiles.size > 0,
    machineFile,

    async findPlaces() {
      await wait(800);
      const folders = [
        ...["/mnt/fast", "/mnt/fast/projects", "/mnt/tank"],
        ...["/mnt/tank/documents", "/mnt/tank/media", "/mnt/tank/media/films"],
        ...["/mnt/tank/media/music", "/mnt/tank/photos"],
        ...["/mnt/tank/photos/2025", "/mnt/tank/photos/2026"],
      ];
      return {
        pools: [
          { name: "fast", freeBytes: 610 * GiB },
          { name: "tank", freeBytes: 5200 * GiB },
        ],
        folders: [...new Set([...folders, ...made])]
          .filter((path) => path !== "/mnt/tank/scans")
          .toSorted(),
        isos: [
          {
            ...{ path: "/mnt/tank/isos/debian-13-netinst.iso" },
            bytes: 0.7 * GiB,
          },
          { path: "/mnt/tank/isos/windows-11.iso", bytes: 6.2 * GiB },
        ],
        owners: [0, 1101, 1102, 1103],
        disks: [
          ...new Set([
            ...homelab.knownDisks,
            ...homelab.vms.flatMap(({ disk }) => (disk ? [disk] : [])),
            ...homelab.restoredDisks,
          ]),
        ],
      };
    },

    async sealMachineSecrets(machineId, values) {
      await wait(600);
      const file = nameOf(machineId, "secrets.env");
      const own = values.map(({ name, value }) => [name, value]);
      const before = homelab.machineFiles.get(file);
      return {
        file,
        seen: before === undefined ? "" : contentId(before),
        text: seal(Object.fromEntries(own), before),
      };
    },

    changeMachine: (_, save, progress) =>
      changes.run(async () => {
        const now = homelab.machineFiles.get(machineFile(home)) ?? "";
        const text = await save(contentId(now));
        progress.step("Waiting until Home server has it");
        await wait(1200);
        await apply(text, progress);
      }),

    async saveVm(vmId, progress) {
      progress.step("Taking a snapshot");
      await wait(600);
      save(find(vmId));
    },
    async undoVm(vmId, _, progress) {
      const vm = find(vmId);
      const { state } = vm;
      if (state === "running") {
        progress.step(`Shutting down ${vm.name}`);
        await wait(1500);
      }
      vm.state = "stopped";
      show();
      progress.step("Taking a snapshot");
      await wait(600);
      save(vm, true);
      progress.step("Putting the snapshot back");
      await wait(1500);
      if (state !== "running") return;
      progress.step(`Starting ${vm.name}`);
      await wait(1000);
      vm.state = "running";
      show();
    },
    async deleteVmState(vmId, state) {
      await wait(500);
      const vm = find(vmId);
      vm.states = vm.states?.filter(({ id }) => id !== state);
      show();
    },

    async deleteVm(vmId, _, progress) {
      progress.step(`Deleting ${vmId.split("/")[1]}`);
      await wait(1000);
    },

    openConsole(vmId, _, { tell, end }) {
      const name = vmId.split("/")[1]!;
      const vm = homelab.vms.find(({ id }) => id === vmId);
      if (vm?.state !== "running") {
        throw new Problem(`${name} isn't running. Start it first.`, 409);
      }
      const say = (text: string) => tell(Buffer.from(text));
      say(
        `\r\n${name} is a made-up VM.\r\nThe console only repeats what you type.\r\n`,
      );
      say(`\r\nDebian GNU/Linux 13 ${name} ttyS0\r\n\r\n${name} login: `);
      let typed = "";
      let isOpen = true;
      return {
        input(bytes) {
          for (const letter of bytes.toString()) {
            if (letter === "\r") {
              const answer = typed === "" ? "" : `Hello, ${typed}.\r\n`;
              say(`\r\n${answer}${name} login: `);
              typed = "";
            } else if (letter === "\u007f") {
              if (typed === "") continue;
              typed = typed.slice(0, -1);
              say("\b \b");
            } else if (letter >= " ") {
              typed += letter;
              say(letter);
            }
          }
        },
        resize() {},
        close() {
          if (!isOpen) return;
          isOpen = false;
          end();
        },
      };
    },
  };
}
