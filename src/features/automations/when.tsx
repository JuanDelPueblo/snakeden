import { cn } from "cn";
import { useEffect, useId, useState } from "react";
import { newestTag } from "@/config/source.ts";
import {
  readSchedule,
  type ScheduleChoice,
  writeSchedule,
} from "@/config/schedule-choice.ts";
import { describeSchedule } from "@/config/schedule-words.ts";
import type { When } from "@/config/change-automations.ts";
import { Problem } from "@/core/drivers.ts";
import type { App } from "@/core/types.ts";
import { load } from "@/web/api.ts";
import { Field, OptionCard, Select } from "@/web/components/form.tsx";
import { useNow } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Input } from "@/web/components/ui/input.tsx";
import { formatSchedule, formatUpcoming } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import {
  CalendarClockIcon,
  GitCommitHorizontalIcon,
  HandIcon,
} from "lucide-react";
import type { NextRun } from "./edit-api.ts";

/** What the form holds. What isn't chosen now is kept, for whoever comes back to it. */
export type WhenDraft = {
  by: When["by"];
  schedule: ScheduleChoice;
  repo: string;
  /** Undefined for the newest version. */
  branch?: string;
};

export function openWhen(when?: When): WhenDraft {
  return {
    by: when?.by ?? "schedule",
    schedule:
      when?.by === "schedule"
        ? readSchedule(when.schedule)
        : { every: "day", hour: 4, minute: 0 },
    repo: when?.by === "project" ? when.repo : "",
    ...(when?.by === "project" &&
      when.ref !== newestTag && { branch: when.ref }),
  };
}

export function readWhenDraft(draft: WhenDraft): When {
  switch (draft.by) {
    case "schedule":
      return { by: "schedule", schedule: writeSchedule(draft.schedule) };
    case "project":
      return {
        by: "project",
        repo: addressOf(draft.repo),
        ref: draft.branch?.trim() ?? newestTag,
      };
    case "hand":
      return { by: "hand" };
  }
}

/** Most people know a project as "owner/project", and copy its address with something behind it. */
function addressOf(text: string): string {
  const address = text
    .trim()
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "");
  if (/^[\w.-]+\/[\w.-]+$/.test(address))
    return `https://github.com/${address}`;
  const [atGithub] =
    /^(https:\/\/)?github\.com\/[^/]+\/[^/]+/i.exec(address) ?? [];
  return atGithub ? atGithub.replace(/^(https:\/\/)?/, "https://") : address;
}

export function WhenCard({
  app,
  folder,
  isOff,
  draft,
  onChange,
}: {
  app: App;
  /** For a build from a folder of the app. No other project says when that has something new. */
  folder?: string;
  isOff: boolean;
  draft: WhenDraft;
  onChange: (draft: WhenDraft) => void;
}) {
  const choose = (by: When["by"]) => onChange({ ...draft, by });
  const common = { group: "when", chosen: draft.by, onChoose: choose };
  return (
    <SectionCard title="When to run">
      <div className="flex flex-col gap-5">
        <div
          role="radiogroup"
          aria-label="When to run"
          className={cn(
            "grid gap-2",
            folder ? "@lg:grid-cols-2" : "@lg:grid-cols-3",
          )}
        >
          <OptionCard
            {...common}
            value="schedule"
            icon={CalendarClockIcon}
            title="On a schedule"
            detail={
              folder
                ? `And when the folder ${folder} changes in Git`
                : "Every hour, day, week or month"
            }
          />
          {!folder && (
            <OptionCard
              {...common}
              value="project"
              icon={GitCommitHorizontalIcon}
              title="With a new version"
              detail="Of a public project, such as one on GitHub"
            />
          )}
          <OptionCard
            {...common}
            value="hand"
            icon={HandIcon}
            title="By hand"
            detail="Only with Run now"
          />
        </div>
        {draft.by === "schedule" && (
          <ScheduleFields
            {...{ app, isOff }}
            choice={draft.schedule}
            onChange={(schedule) => onChange({ ...draft, schedule })}
          />
        )}
        {draft.by === "project" && (
          <ProjectFields draft={draft} onChange={onChange} />
        )}
      </div>
    </SectionCard>
  );
}

const days = [1, 2, 3, 4, 5, 6, 0].map((day) => ({
  day,
  // 4 January 1970 was a Sunday.
  name: new Intl.DateTimeFormat("en-GB", {
    ...{ weekday: "long", timeZone: "UTC" },
  }).format((3 + day) * 86_400_000),
}));

function ScheduleFields({
  app,
  isOff,
  choice,
  onChange,
}: {
  app: App;
  isOff: boolean;
  choice: ScheduleChoice;
  onChange: (choice: ScheduleChoice) => void;
}) {
  const hour = "hour" in choice ? choice.hour : 4;
  const minute = "minute" in choice ? choice.minute : 0;
  const fields = writeSchedule(choice);
  function repeat(every: string) {
    switch (every as ScheduleChoice["every"]) {
      case "hour":
        return onChange({ every: "hour", minute });
      case "day":
        return onChange({ every: "day", hour, minute });
      case "week":
        return onChange({ every: "week", weekday: 1, hour, minute });
      case "month":
        return onChange({ every: "month", day: 1, hour, minute });
      case "custom":
        return onChange({ every: "custom", fields });
    }
  }
  const two = (value: number) => String(value).padStart(2, "0");
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 @md:grid-cols-3">
        <Field label="Repeat">
          {(props) => (
            <Select {...props} value={choice.every} onChange={repeat}>
              <option value="hour">Every hour</option>
              <option value="day">Every day</option>
              <option value="week">Every week</option>
              <option value="month">Every month</option>
              <option value="custom">Custom (cron)</option>
            </Select>
          )}
        </Field>
        {choice.every === "week" && (
          <Field label="Day">
            {(props) => (
              <Select
                {...props}
                value={String(choice.weekday)}
                onChange={(day) =>
                  onChange({ ...choice, weekday: Number(day) })
                }
              >
                {days.map(({ day, name }) => (
                  <option key={day} value={day}>
                    {name}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}
        {choice.every === "month" && (
          <Field
            label="Day of the month"
            hint={
              choice.day > 28
                ? "Months without this day are skipped."
                : undefined
            }
          >
            {(props) => (
              <NumberInput
                {...props}
                {...{ min: 1, max: 31, value: choice.day }}
                onChange={(day) => onChange({ ...choice, day })}
              />
            )}
          </Field>
        )}
        {choice.every === "hour" && (
          <Field label="Minutes past">
            {(props) => (
              <NumberInput
                {...props}
                {...{ min: 0, max: 59, value: choice.minute }}
                onChange={(minute) => onChange({ ...choice, minute })}
              />
            )}
          </Field>
        )}
        {"hour" in choice && (
          <Field label="Time">
            {(props) => (
              <Input
                {...props}
                type="time"
                required
                value={`${two(choice.hour)}:${two(choice.minute)}`}
                onChange={({ target }) => {
                  const [hour, minute] = target.value.split(":").map(Number);
                  if (hour === undefined || minute === undefined) return;
                  onChange({ ...choice, hour, minute });
                }}
              />
            )}
          </Field>
        )}
        {choice.every === "custom" && (
          <div className="@md:col-span-2">
            <Field
              label="Cron"
              hint="Minute, hour, day, month and weekday, such as 0 4 * * 1-5"
            >
              {(props) => (
                <Input
                  {...props}
                  value={choice.fields}
                  required
                  maxLength={100}
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono"
                  onChange={({ target }) =>
                    onChange({ ...choice, fields: target.value })
                  }
                />
              )}
            </Field>
          </div>
        )}
      </div>
      <NextTime {...{ app, isOff }} schedule={fields} />
    </div>
  );
}

/** A number that can be empty while somebody writes another one. */
function NumberInput({
  value,
  onChange,
  ...props
}: {
  id: string;
  min: number;
  max: number;
  value: number;
  onChange: (value: number) => void;
}) {
  const [text, setText] = useState(String(value));
  return (
    <Input
      {...props}
      type="number"
      required
      value={Number(text) === value ? text : String(value)}
      onChange={({ target }) => {
        setText(target.value);
        const { valueAsNumber: next } = target;
        if (target.validity.valid && !Number.isNaN(next)) onChange(next);
      }}
    />
  );
}

/** The schedule in words, with its next time, so that nobody has to work out what they have chosen. */
function NextTime({
  app,
  isOff,
  schedule,
}: {
  app: App;
  isOff: boolean;
  schedule: string;
}) {
  const [next, setNext] = useState<{ at?: string; problem?: string }>();
  const machine = useDen("machines")?.find(({ id }) => id === app.machineId);
  const now = useNow();
  const id = useId();
  useEffect(() => {
    const leaving = new AbortController();
    const query = new URLSearchParams({ app: app.id, schedule });
    const timer = setTimeout(() => {
      load<NextRun>(`/api/automations/next?${query}`, leaving.signal).then(
        setNext,
        (error: unknown) => {
          if (leaving.signal.aborted) return;
          if (!(error instanceof Problem)) throw error;
          setNext({ problem: error.message });
        },
      );
    }, 300);
    return () => {
      clearTimeout(timer);
      leaving.abort();
    };
  }, [app.id, schedule]);
  const { timeZone } = app.automations ?? {};
  // One zone can have several names, so the clocks themselves count.
  const clockOf = (timeZone?: string) =>
    new Intl.DateTimeFormat("en-GB", {
      ...{ dateStyle: "short", timeStyle: "short", timeZone },
    }).format(now);
  const isElsewhere = timeZone !== undefined && clockOf(timeZone) !== clockOf();
  return (
    <div id={id} aria-live="polite">
      {next?.problem ? (
        <p className="text-destructive">{next.problem}</p>
      ) : (
        <p>
          <span className="font-medium">
            {formatSchedule(describeSchedule(schedule))}
          </span>
          {isOff && (
            <span className="text-muted-foreground"> · Turned off</span>
          )}
          {next?.at && !isOff && (
            <span className="text-muted-foreground">
              {" · "}Next run {formatUpcoming(Date.parse(next.at), now)}
              {isElsewhere && " by your clock"}
            </span>
          )}
        </p>
      )}
      {isElsewhere && !next?.problem && (
        <p className="text-muted-foreground">
          {machine?.name ?? "The machine"} uses the time of{" "}
          {timeZone.split("/").at(-1)!.replaceAll("_", " ")}.
        </p>
      )}
    </div>
  );
}

function ProjectFields({
  draft,
  onChange,
}: {
  draft: WhenDraft;
  onChange: (draft: WhenDraft) => void;
}) {
  return (
    <div className="grid gap-4 @md:grid-cols-2">
      <div className="@md:col-span-2">
        <Field
          label="Project"
          hint="Its address, such as https://github.com/owner/project"
        >
          {(props) => (
            <Input
              {...props}
              value={draft.repo}
              required
              maxLength={300}
              inputMode="url"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={({ target }) =>
                onChange({ ...draft, repo: target.value })
              }
            />
          )}
        </Field>
      </div>
      <Field label="Run for">
        {(props) => (
          <Select
            {...props}
            value={draft.branch === undefined ? "version" : "change"}
            onChange={(kind) =>
              onChange({
                ...draft,
                branch: kind === "version" ? undefined : "main",
              })
            }
          >
            <option value="version">Each new version</option>
            <option value="change">Each change on a branch</option>
          </Select>
        )}
      </Field>
      {draft.branch !== undefined && (
        <Field label="Branch">
          {(props) => (
            <Input
              {...props}
              value={draft.branch}
              required
              maxLength={200}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={({ target }) =>
                onChange({ ...draft, branch: target.value })
              }
            />
          )}
        </Field>
      )}
    </div>
  );
}
