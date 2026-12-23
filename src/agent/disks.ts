import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type { DiskReport } from "./protocol.ts";
import type { Run } from "./run.ts";
import { AgentProblem } from "./system.ts";

/** An entry of `lsblk --json`. A partition or a volume is a child of what it is on. */
type LsblkEntry = {
  kname?: unknown;
  type?: unknown;
  size?: unknown;
  rota?: unknown;
  model?: unknown;
  serial?: unknown;
  wwn?: unknown;
  tran?: unknown;
  children?: LsblkEntry[];
};

/** A whole disk, as Linux knows it without asking the disk. */
export type Block = {
  id: string;
  name: string;
  model?: string;
  serial?: string;
  sizeBytes: number;
  kind: DiskReport["kind"];
  /** The names of its partitions, and of the volumes on it. */
  parts: string[];
};

const lsblkCommand = [
  "lsblk",
  "--json",
  "--bytes",
  "--output",
  // Without NAME, it makes a flat list of the disks and what is on them.
  "NAME,KNAME,TYPE,SIZE,ROTA,MODEL,SERIAL,WWN,TRAN",
];

/** Linux calls these disks too, but they are made of memory, files, networks or other disks. */
const notReal =
  /^(loop|zram|ram|zd|nbd|rbd|drbd|sr|fd|md|dm-)|^mmcblk\d+(boot|rpmb)/;

export async function readBlocks(run: Run): Promise<Block[]> {
  const { out, error } = await run(lsblkCommand, { timeoutMs: 20_000 });
  if (!out) throw new Error(`lsblk said nothing. ${error}`);
  return translateBlocks(JSON.parse(out));
}

export function translateBlocks(reply: unknown): Block[] {
  const entries = (reply as { blockdevices?: LsblkEntry[] } | null)
    ?.blockdevices;
  // Otherwise all disks would seem to be gone.
  if (!Array.isArray(entries)) throw new Error("lsblk gave no list of disks.");
  const ids = new Set<string>();
  return entries.flatMap((entry) => {
    const name = String(entry.kname);
    const sizeBytes = Number(entry.size);
    // A card reader without a card has no size.
    if (entry.type !== "disk" || notReal.test(name) || !(sizeBytes > 0)) {
      return [];
    }
    const model = clean(entry.model);
    const serial = clean(entry.serial);
    let id = diskId(name, model, serial, clean(entry.wwn));
    if (ids.has(id)) {
      // The same disk again, over a second cable.
      if (entry.children?.some((child) => child.type === "mpath")) return [];
      id = diskId(name);
    }
    ids.add(id);
    // Virtual disks and USB sticks claim to turn, so only a disk with a common cable is believed.
    const turns = entry.rota === true || entry.rota === "1";
    const believed =
      !/^(vd|xvd|mmcblk)/.test(name) &&
      !["usb", null].includes(entry.tran as null);
    return {
      id,
      name,
      model,
      serial,
      sizeBytes,
      kind: !turns ? "ssd" : believed ? "hdd" : "unknown",
      parts: (entry.children ?? []).flatMap(namesIn),
    } satisfies Block;
  });
}

function namesIn(entry: LsblkEntry): string[] {
  return [String(entry.kname), ...(entry.children ?? []).flatMap(namesIn)];
}

/** Some cheap disks share a WWN or a serial number, so all of it counts together. */
function diskId(name: string, model = "", serial = "", wwn = ""): string {
  if (!serial && !/[1-9a-f]/i.test(wwn.replace(/^(0x|eui\.|naa\.)/, ""))) {
    return `name-${name.replace(/[^\w-]/g, "-")}`.slice(0, 64);
  }
  const hash = createHash("sha256").update([wwn, serial, model].join("\n"));
  return `disk-${hash.digest("hex").slice(0, 32)}`;
}

function clean(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

// What the disk says itself.

type Status = { value?: number; remaining_percent?: number };
type Named = { value?: number };
/** The parts of an answer of `smartctl --json` that matter here (ataprint.cpp, nvmeprint.cpp, scsiprint.cpp). */
export type SmartReply = {
  smartctl?: { exit_status?: number; messages?: { string?: string }[] };
  model_name?: string;
  scsi_model_name?: string;
  serial_number?: string;
  rotation_rate?: number;
  device?: { protocol?: string };
  smart_support?: { available?: boolean };
  smart_status?: { passed?: boolean; scsi?: { asc?: number; ascq?: number } };
  temperature?: {
    current?: number;
    op_limit_max?: number;
    limit_max?: number;
    drive_trip?: number;
  };
  power_on_time?: { hours?: number };
  ata_smart_data?: {
    self_test?: { status?: Status };
    capabilities?: { self_tests_supported?: boolean };
  };
  ata_smart_attributes?: {
    table?: {
      id: number;
      name?: string;
      when_failed?: string;
      flags?: { prefailure?: boolean };
      raw?: { value?: number };
    }[];
  };
  ata_smart_self_test_log?: Record<
    string,
    { table?: { type?: Named; status?: Status; lifetime_hours?: number }[] }
  >;
  nvme_smart_health_information_log?: { critical_warning?: number };
  /** Only from versions after 7.4. Before that, `readNvmeLimit` asks Linux. */
  nvme_composite_temperature_threshold?: {
    warning?: number;
    critical?: number;
  };
  nvme_optional_admin_commands?: { self_test?: boolean };
  nvme_self_test_log?: {
    current_self_test_operation?: Named;
    current_self_test_completion_percent?: number;
    /** An unused place is null. */
    table?: ({
      self_test_code?: Named;
      self_test_result?: Named;
      power_on_hours?: number;
    } | null)[];
  };
  scsi_extended_self_test_seconds?: number;
  /** Also `scsi_self_test_1` to `scsi_self_test_19`. */
  scsi_self_test_0?: ScsiTest;
};
type ScsiTest = {
  code?: Named;
  result?: Named;
  power_on_time?: { hours?: number };
};

type Length = "short" | "long" | "other";
type SelfTest = {
  length: Length;
  progress?: number;
  passed?: boolean;
  /** How long the disk had run when the test ended. */
  hours?: number;
};
type SmartFacts = Omit<
  DiskReport,
  "id" | "name" | "sizeBytes" | "kind" | "selfTest"
> & {
  kind?: "hdd" | "ssd";
  selfTest?: SelfTest;
  /** How many hours of running ago that test ended. */
  testedHoursAgo?: number;
};

/** Fewer than this can come from one lost write or a power cut, and often heal by themselves. */
const worryingSectors = 5;
/** Some makers put several numbers into one. That can't be a count. */
const mostSectors = 10_000_000;
/** The limits of the temperature. Hot isn't the same as broken. */
const temperatureAttributes = [190, 194, 231];

export function translateSmart(reply: SmartReply): SmartFacts {
  const tests = readTests(reply);
  const hoursOn = hoursOf(reply.power_on_time?.hours);
  const problem = findProblem(reply, tests);
  const attributes = reply.ata_smart_attributes?.table ?? [];
  const known =
    reply.smart_support?.available !== false &&
    (typeof reply.smart_status?.passed === "boolean" || attributes.length > 0);
  const { rotation_rate: rotation, temperature } = reply;
  return {
    model: clean(reply.model_name) ?? clean(reply.scsi_model_name),
    serial: clean(reply.serial_number),
    kind:
      rotation === 0 || reply.device?.protocol === "NVMe"
        ? "ssd"
        : rotation && rotation > 0
          ? "hdd"
          : undefined,
    condition: problem ? "failing" : known ? "healthy" : "unknown",
    problem,
    // Zero is what a controller says that doesn't know.
    temperatureC: within(temperature?.current, -40, 150) || undefined,
    hottestC: [
      reply.nvme_composite_temperature_threshold?.warning,
      reply.nvme_composite_temperature_threshold?.critical,
      temperature?.op_limit_max,
      temperature?.limit_max,
      temperature?.drive_trip,
    ].find(isSaneLimit),
    hoursOn,
    canTest: known && canTest(reply),
    selfTest: tests[0],
    testedHoursAgo: hoursSince(
      tests[0],
      hoursOn,
      reply.nvme_self_test_log !== undefined,
    ),
  };
}

const isSaneLimit = (value: number | undefined) =>
  within(value, 45, 120) !== undefined;

function within(value: unknown, low: number, high: number): number | undefined {
  return typeof value === "number" && value >= low && value <= high
    ? value
    : undefined;
}

const hoursOf = (value: unknown) =>
  Number.isInteger(value) ? within(value, 0, 10_000_000) : undefined;

function hoursSince(
  test: SelfTest | undefined,
  hoursOn: number | undefined,
  isNvme: boolean,
): number | undefined {
  const hours = hoursOf(test?.hours);
  if (hours === undefined || hoursOn === undefined || hours > hoursOn) {
    return undefined;
  }
  // ATA and SCSI count the hour of a test in 16 bits, which are full after seven years.
  return isNvme ? hoursOn - hours : (hoursOn - hours) % 65_536;
}

function canTest(reply: SmartReply): boolean {
  return (
    reply.ata_smart_data?.capabilities?.self_tests_supported ??
    reply.nvme_optional_admin_commands?.self_test ??
    (reply.nvme_self_test_log !== undefined ||
      reply.scsi_self_test_0 !== undefined ||
      reply.scsi_extended_self_test_seconds !== undefined)
  );
}

/** The newest first. One that runs has a progress, and one that was cancelled has no result. */
function readTests(reply: SmartReply): SelfTest[] {
  const lengthOf = (
    code: number | undefined,
    short: number[],
    long: number[],
  ): Length =>
    short.includes(code!) ? "short" : long.includes(code!) ? "long" : "other";
  const running = (length: Length, percent: number | undefined): SelfTest => ({
    length,
    progress: (within(percent, 0, 100) ?? 0) / 100,
  });

  const nvme = reply.nvme_self_test_log;
  if (nvme) {
    const operation = nvme.current_self_test_operation?.value;
    const done = (nvme.table ?? []).flatMap((test) => {
      const result = test?.self_test_result?.value;
      return test
        ? {
            length: lengthOf(test.self_test_code?.value, [1], [2]),
            passed:
              result === 0 || ([5, 6, 7].includes(result!) ? false : undefined),
            hours: test.power_on_hours,
          }
        : [];
    });
    if (!operation) return done;
    return [
      running(
        lengthOf(operation, [1], [2]),
        nvme.current_self_test_completion_percent,
      ),
      ...done,
    ];
  }

  const scsi = Array.from(
    { length: 20 },
    (_, i) => (reply as Record<string, unknown>)[`scsi_self_test_${i}`],
  ) as (ScsiTest | undefined)[];
  if (scsi[0]) {
    return scsi.flatMap((test) => {
      if (!test) return [];
      const result = test.result?.value;
      const length = lengthOf(test.code?.value, [1, 5], [2, 6]);
      if (result === 15) return running(length, undefined);
      return {
        length,
        passed:
          result === 0 || ([4, 5, 6, 7].includes(result!) ? false : undefined),
        hours: test.power_on_time?.hours,
      };
    });
  }

  const log = reply.ata_smart_self_test_log;
  // The upper half of the status says how it went. The lower one counts what is left, in steps of 10%.
  const outcome = (status: Status | undefined) => (status?.value ?? 0) >> 4;
  const left = (status: Status | undefined) =>
    100 - (status?.remaining_percent ?? 100);
  const logged: SelfTest[] = (
    (log?.extended ?? log?.standard)?.table ?? []
  ).map((test) => {
    const length = lengthOf(test.type?.value, [1, 0x81], [2, 0x82]);
    const result = outcome(test.status);
    if (result === 15) return running(length, left(test.status));
    return {
      length,
      passed: result === 0 || (result >= 3 ? false : undefined),
      hours: test.lifetime_hours,
    };
  });
  const now = reply.ata_smart_data?.self_test?.status;
  if (outcome(now) !== 15) return logged.filter((test) => !isRunning(test));
  return [
    running(logged.find(isRunning)?.length ?? "other", left(now)),
    ...logged.filter((test) => !isRunning(test)),
  ];
}

const isRunning = (test: SelfTest | undefined) => test?.progress !== undefined;

/** One sentence about what is wrong, or nothing. The exit code of smartctl isn't enough, because it also counts what was once wrong. */
function findProblem(reply: SmartReply, tests: SelfTest[]): string | undefined {
  const soon = "The disk says that it will fail soon.";
  const attributes = reply.ata_smart_attributes?.table ?? [];
  const failed = reply.smart_status?.passed === false;

  const warning = reply.nvme_smart_health_information_log?.critical_warning;
  if (warning !== undefined) {
    // Figure 208 of NVM Express Base Specification 2.0. Bit 1 is about the temperature.
    if (warning & 8)
      return "The disk can only be read now. Nothing can be saved on it.";
    if (warning & 4) return "The disk says that it isn't reliable anymore.";
    if (warning & 1) return "Almost no spare memory is left.";
    if (warning & 16) return "The disk can lose data when the power goes out.";
  } else if (reply.smart_status?.scsi) {
    const { asc, ascq } = reply.smart_status.scsi;
    // 5Dh predicts a failure. 0Bh only warns, and 01h and 02h are about the temperature.
    if (asc === 0x5d) return soon;
    if (failed && asc === 0x0b && ascq !== 1 && ascq !== 2) {
      return "The disk has found a problem with itself.";
    }
  } else if (failed) return soon;

  const failing = attributes.filter(
    ({ id, when_failed }) =>
      when_failed === "now" && !temperatureAttributes.includes(id),
  );
  if (failing.some(({ flags }) => flags?.prefailure)) return soon;

  const damaged = Math.max(
    0,
    ...attributes
      .filter(
        ({ id, name }) =>
          (id === 197 || id === 198) && /pending|uncorrect/i.test(name ?? ""),
      )
      .map(({ raw }) => within(raw?.value, 0, mostSectors) ?? 0),
  );
  if (damaged >= worryingSectors) return `${damaged} damaged sectors.`;

  // Only another long test can say that what a long one has found is over.
  const ended = tests.filter(({ passed }) => passed !== undefined);
  const newest = [ended[0], ended.find(({ length }) => length !== "short")];
  if (newest.some((test) => test?.passed === false)) {
    return "The last self-test found an error.";
  }
  if (failing.length > 0)
    return "The disk is past the limits that its maker set.";
  return undefined;
}

// When to ask.

const minute = 60_000;
const everythingMs = 60 * minute;
const temperatureMs = 5 * minute;
const testMs = minute;
/** How long a failing disk is still reported after it's gone, unless it was replaced. */
const goneMs = 7 * 24 * 60 * minute;
/** How long a report waits for slow disks. After that, it uses what they said before. */
const patienceMs = 25_000;
const atOnce = 4;

const everything = [
  "-i",
  "-H",
  "-c",
  "-A",
  "-l",
  "selftest",
  "-l",
  "scttempsts",
];

type Known = {
  facts?: SmartFacts;
  testAt?: { key: string; at: string };
  /** The test that was started here. ATA disks don't say how long the one is that runs. */
  started?: "short" | "long";
  everythingAt: number;
  temperatureAt: number;
  reading?: Promise<void>;
  /** The disk as it was last in the machine. */
  block?: Block;
  /** Since when Linux doesn't find it anymore. */
  goneAt?: number;
};

export type DisksOptions = {
  run: Run;
  now?: () => number;
  patienceMs?: number;
  /** The limit in Linux for a disk whose answer has none. */
  readLimit?: (name: string) => Promise<number | undefined>;
};

/** Asks the disks as rarely as possible, never wakes one, and remembers what they said. */
export function createDisks(options: DisksOptions) {
  const { run, now = Date.now, readLimit = readNvmeLimit } = options;
  const disks = new Map<string, Known>();

  async function ask(
    { id, name }: Block,
    flags: string[],
  ): Promise<SmartReply> {
    const command = ["smartctl", "--json=c", ...flags, `/dev/${name}`];
    const { out } = await run(command, { timeoutMs: 45_000, about: id });
    // The exit code is a set of flags. What matters of them is in the answer.
    return JSON.parse(out) as SmartReply;
  }

  async function refresh(block: Block, known: Known): Promise<void> {
    const all = now() >= known.everythingAt;
    known.temperatureAt = now() + temperatureMs;
    // Should it hang or fail, the next try has to wait as well.
    if (all) known.everythingAt = now() + everythingMs;
    try {
      const reply = await ask(block, [
        "-n",
        "standby",
        ...(all ? everything : ["-A"]),
      ]);
      if (isAsleep(reply)) {
        if (all) known.everythingAt = now() + temperatureMs;
        return;
      }
      const facts = translateSmart(reply);
      if (!all) {
        if (!known.facts) return;
        known.facts.temperatureC = facts.temperatureC;
        known.facts.hoursOn = facts.hoursOn ?? known.facts.hoursOn;
        return;
      }
      if (facts.condition === "unknown" && known.facts) {
        // A disk often stops to answer when it dies. What it said before that still counts.
        known.facts.temperatureC = undefined;
        if (isRunning(known.facts.selfTest)) known.facts.selfTest = undefined;
        known.everythingAt = now() + temperatureMs;
        return;
      }
      if (isRunning(facts.selfTest)) {
        if (facts.selfTest!.length === "other" && known.started) {
          facts.selfTest!.length = known.started;
        }
        known.everythingAt = now() + testMs;
      } else known.started = undefined;
      if (facts.condition !== "unknown") {
        facts.hottestC ??= await readLimit(block.name).catch(() => undefined);
      }
      // The disk only counts hours. The date stays the same for as long as the test does.
      const key = `${facts.selfTest?.length} ${facts.selfTest?.hours}`;
      const ago = facts.testedHoursAgo;
      if (ago === undefined) known.testAt = undefined;
      else if (known.testAt?.key !== key) {
        const at = new Date(now() - ago * 60 * minute).toISOString();
        known.testAt = { key, at };
      }
      known.facts = facts;
    } catch (error) {
      // Without smartctl, trying again costs nothing, and somebody may install it.
      if (isMissing(error)) known.everythingAt = 0;
      else console.error(`Couldn't ask the disk ${block.name}:`, error);
    }
  }

  function knownOf(id: string): Known {
    let known = disks.get(id);
    if (!known) {
      known = { everythingAt: 0, temperatureAt: 0 };
      disks.set(id, known);
    }
    return known;
  }

  function reportOf({ parts: _, ...block }: Block): DiskReport {
    const known = knownOf(block.id);
    if (!known.facts) return { ...block, condition: "unknown", canTest: false };
    const { testedHoursAgo: __, selfTest, ...facts } = known.facts;
    return {
      ...block,
      ...facts,
      model: facts.model ?? block.model,
      serial: facts.serial ?? block.serial,
      kind: facts.kind ?? block.kind,
      selfTest: selfTest && {
        length: selfTest.length,
        progress: selfTest.progress,
        passed: selfTest.passed,
        at: known.testAt?.at,
      },
    };
  }

  /**
   * The failing disks that Linux lost. That is how many of them die, so they stay in the report. One that
   * somebody replaced doesn't: a new disk that is as large has come since then.
   */
  function reportGone(blocks: Block[]): DiskReport[] {
    const present = new Set(blocks.map(({ id }) => id));
    const added = blocks.filter(({ id }) => !disks.has(id));
    const gone: DiskReport[] = [];
    for (const [id, known] of disks) {
      if (present.has(id)) {
        known.goneAt = undefined;
        continue;
      }
      const { block, facts } = known;
      known.goneAt ??= now();
      const isReplaced = added.some(
        ({ sizeBytes }) => sizeBytes >= (block?.sizeBytes ?? 0) * 0.95,
      );
      if (
        !block ||
        facts?.condition !== "failing" ||
        isReplaced ||
        now() - known.goneAt >= goneMs
      ) {
        disks.delete(id);
        continue;
      }
      gone.push({
        ...reportOf(block),
        problem: `${facts.problem} The machine doesn't find it anymore.`,
        temperatureC: undefined,
        canTest: false,
        selfTest: undefined,
      });
    }
    return gone;
  }

  return {
    async read(blocks: Block[]): Promise<DiskReport[]> {
      const gone = reportGone(blocks);
      for (const block of blocks) knownOf(block.id).block = block;
      const waiting = blocks.filter(({ id }) => {
        const known = knownOf(id);
        const due = Math.min(known.everythingAt, known.temperatureAt);
        return known.reading || now() >= due;
      });
      let next = 0;
      const readSome = async () => {
        while (next < waiting.length) {
          const block = waiting[next++]!;
          const known = knownOf(block.id);
          await (known.reading ??= refresh(block, known).finally(() => {
            known.reading = undefined;
          }));
        }
      };
      let timer: Timer | undefined;
      await Promise.race([
        Promise.all(Array.from({ length: atOnce }, readSome)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, options.patienceMs ?? patienceMs);
        }),
      ]);
      clearTimeout(timer);
      return [...blocks.map(reportOf), ...gone];
    },

    /** Throws a `AgentProblem` when the disk can't do it now. `id` is one that `read` gave. */
    async startTest(id: string, length: "short" | "long"): Promise<void> {
      const known = disks.get(id);
      // Linux may have given the name to another disk since then.
      const block = (await readBlocks(run)).find((one) => one.id === id);
      if (!known || !block) {
        throw new AgentProblem("This disk isn't in the machine anymore.");
      }
      const facts = translateSmart(
        await ask(block, everything).catch((error: unknown) => {
          if (isMissing(error)) {
            throw new AgentProblem(
              "This machine has no program that tests disks.",
            );
          }
          throw error;
        }),
      );
      if (!facts.canTest) {
        throw new AgentProblem("This disk can't test itself.");
      }
      if (isRunning(facts.selfTest)) {
        throw new AgentProblem("This disk is already testing itself.");
      }
      const { smartctl } = await ask(block, ["-t", length]);
      // Only these flags say that the order wasn't given. The others are about the health.
      if ((smartctl?.exit_status ?? 1) & 7) {
        console.error("The self-test didn't start:", smartctl?.messages);
        throw new AgentProblem(
          "The disk didn't start the test. Try again later.",
        );
      }
      known.started = length;
      known.everythingAt = 0;
    },
  };
}

export type Disks = ReturnType<typeof createDisks>;

const isAsleep = (reply: SmartReply) =>
  !reply.smart_status &&
  (reply.smartctl?.messages ?? []).some(({ string }) =>
    /^Device is in .*(STANDBY|SLEEP).* mode/i.test(string ?? ""),
  );

export const isMissing = (error: unknown) =>
  (error as { code?: unknown } | null)?.code === "ENOENT";

/** The limits of an NVMe disk, which Linux gives in thousandths of a degree. */
async function readNvmeLimit(name: string): Promise<number | undefined> {
  if (!name.startsWith("nvme")) return undefined;
  const folder = `/sys/block/${name}/device`;
  const sensor = (await readdir(folder)).find((one) => /^hwmon\d+$/.test(one));
  if (!sensor) return undefined;
  for (const file of ["temp1_max", "temp1_crit"]) {
    const text = await readFile(`${folder}/${sensor}/${file}`, "utf8").catch(
      () => "",
    );
    const limit = Math.round(Number.parseInt(text, 10) / 1000);
    if (isSaneLimit(limit)) return limit;
  }
  return undefined;
}
