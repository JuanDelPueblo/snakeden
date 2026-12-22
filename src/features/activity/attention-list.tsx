import {
  CircleCheckIcon,
  InfoIcon,
  OctagonAlertIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { cn } from "cn";
import type { Level } from "@/core/types.ts";
import { List, ListRow } from "@/web/components/list.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { useDen } from "@/web/live.ts";
import { machinePath } from "@/web/paths.ts";
import { type FoundProblem, useProblems } from "@/web/problems.ts";

const looks = {
  critical: {
    icon: OctagonAlertIcon,
    tone: "text-destructive",
    word: "Critical",
  },
  warning: { icon: TriangleAlertIcon, tone: "text-warning", word: "Warning" },
  info: { icon: InfoIcon, tone: "text-muted-foreground", word: "Note" },
} satisfies Record<Level, object>;

/** What is wrong now, the worst first. Each entry leads to the page where it can be looked into. */
export function AttentionList() {
  const problems = useProblems();
  const alerts = useDen("alerts");
  if (alerts && problems.length === 0) {
    return (
      <p className="flex items-center gap-2.5 rounded-2xl border bg-card px-4 py-3 font-medium">
        <CircleCheckIcon aria-hidden className="size-4 text-primary" />
        Nothing needs attention
      </p>
    );
  }
  return (
    <SectionCard title="Needs attention" padded={false}>
      {problems.length === 0 && <ListSkeleton rows={2} />}
      <Entries entries={problems} />
    </SectionCard>
  );
}

/** Alerts that ask for nothing, such as an update that is ready. The badge doesn't count them. */
export function NewsList() {
  const news = (useDen("alerts") ?? []).filter(({ level }) => level === "info");
  if (news.length === 0) return null;
  return (
    <SectionCard title="Good to know" padded={false}>
      <Entries
        entries={news.map(({ machineId, isAboutStorage, ...alert }) => ({
          ...alert,
          href: isAboutStorage
            ? "/storage"
            : machineId
              ? machinePath(machineId)
              : here,
        }))}
      />
    </SectionCard>
  );
}

/** A problem without a page of its own leads here, which is where the person already is. */
const here = "/activity";

function Entries({ entries }: { entries: FoundProblem[] }) {
  return (
    <List>
      {entries.map(({ id, level, title, text, since, href }) => {
        const { icon: Icon, tone, word } = looks[level];
        const time = since && (
          <>
            <span className="sr-only">Since </span>
            <RelativeTime at={since} />
          </>
        );
        return (
          <ListRow
            key={id}
            href={href === here ? undefined : href}
            icon={
              <Icon
                role="img"
                aria-label={word}
                className={cn(
                  "size-4 shrink-0",
                  text && "mt-0.5 self-start",
                  tone,
                )}
              />
            }
            title={title}
            detail={
              <>
                {text}
                <span className="block md:hidden">{time}</span>
              </>
            }
            trailing={
              <span className="shrink-0 text-muted-foreground max-md:hidden">
                {time}
              </span>
            }
          />
        );
      })}
    </List>
  );
}
