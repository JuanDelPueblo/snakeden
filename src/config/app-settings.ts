import { openPortRule, type OpenPort, readOpenPort } from "./ports.ts";
import type { Report } from "./problem.ts";
import { isSchedule, scheduleRule } from "./schedule.ts";
import { findRepeated, readToml } from "./toml.ts";

export type Job = {
  name: string;
  /** The Compose service that does it. */
  service: string;
  /** Five fields of cron, in the time zone of the machine. Without one, it runs when somebody asks. */
  schedule?: string;
};

/** What app.toml says. */
export type AppSettings = {
  /** Whether a new version waits for a person. */
  updates: "ask" | "auto";
  name?: string;
  /** Ports of its containers that the firewall of the machine lets in. */
  ports: OpenPort[];
  /** Without these mount points it must not start. */
  needs: string[];
  jobs: Job[];
  /** Who owns a file from secrets/ on the machine, by the name of the file. */
  secretFiles: Record<string, { user: number; group: number }>;
};

/** For an app without app.toml, and in place of what can't be read. */
export const defaultSettings = (): AppSettings => ({
  updates: "ask",
  ports: [],
  needs: [],
  jobs: [],
  secretFiles: {},
});

const pathRule = {
  is: (path: string) => /^(\/[^/\s]+)+$/.test(path) && !path.includes("/.."),
  hint: "Write a full path without a slash at the end, such as /mnt/data.",
};

export function readAppSettings(text: string, report: Report): AppSettings {
  const settings = defaultSettings();
  const file = readToml(text, report);
  if (!file) return settings;

  const updates = file.text("updates", {
    is: (value) => value === "ask" || value === "auto",
    hint: 'Write "ask" or "auto".',
  });
  if (updates) settings.updates = updates as AppSettings["updates"];
  const name = file.text("name");
  if (name) settings.name = name;
  settings.ports = file
    .texts("ports", openPortRule)
    .map((port) => readOpenPort(port)!);
  settings.needs = file.texts("needs", pathRule);

  for (const table of file.tables("job")) {
    const name = table.need("name", table.text("name"));
    const service = table.need("service", table.text("service"));
    const schedule = table.text("schedule", scheduleRule);
    table.finish();
    if (name && service) {
      settings.jobs.push({
        name,
        service,
        ...(schedule && isSchedule(schedule) && { schedule }),
      });
    }
  }
  findRepeated(
    settings.jobs,
    (job) => job.name,
    (name) =>
      report(`Two jobs have the name "${name}". Give each a name of its own.`),
  );

  const owners = file.table("secret_files");
  for (const file of owners?.names() ?? []) {
    const owner = owners!.text(file, {
      is: (value) => /^\d{1,9}:\d{1,9}$/.test(value),
      hint: 'Write the numbers of the user and the group, such as "1000:1000".',
    });
    if (!owner) continue;
    const [user = 0, group = 0] = owner.split(":").map(Number);
    settings.secretFiles[file] = { user, group };
  }
  file.finish();
  return settings;
}
