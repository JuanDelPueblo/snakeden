import { cn } from "cn";
import {
  ArchiveIcon,
  CircleCheckIcon,
  GitBranchIcon,
  HouseIcon,
  type LucideIcon,
  MessageSquareIcon,
  PlugIcon,
  ServerIcon,
} from "lucide-react";
import { endingToken, type ListedConnection } from "@/core/connection-list.ts";
import { LevelIcon } from "@/web/components/notes.tsx";
import { useNow } from "@/web/components/relative-time.tsx";
import { Spinner } from "@/web/components/spinner.tsx";

const icons: Record<ListedConnection["kind"], LucideIcon> = {
  service: PlugIcon,
  machine: ServerIcon,
  backups: ArchiveIcon,
  den: HouseIcon,
};
const serviceIcons: Record<string, LucideIcon> = {
  GitHub: GitBranchIcon,
  ntfy: MessageSquareIcon,
};

export function ConnectionIcon({
  connection: { kind, name },
  large = false,
}: {
  connection: ListedConnection;
  large?: boolean;
}) {
  const Icon = (kind === "service" && serviceIcons[name]) || icons[kind];
  return (
    <span
      aria-hidden
      className={cn(
        "grid shrink-0 place-items-center bg-secondary text-muted-foreground",
        large ? "size-12 rounded-xl" : "size-9 rounded-lg",
      )}
    >
      <Icon className={large ? "size-6" : "size-5"} />
    </span>
  );
}

/** Whether it needs a hand: something about it doesn't work, or a token of it ends soon. */
export const needsAttention = (one: ListedConnection, now: number) =>
  one.state === "failed" ||
  one.problem !== undefined ||
  one.alerts !== undefined ||
  endingToken(one, now) !== undefined;

/** The state in two or three words, the same in the list and on the page. */
export function ConnectionState({
  connection,
}: {
  connection: ListedConnection;
}) {
  const now = useNow();
  const { state, kind, problem, alerts } = connection;
  const token = endingToken(connection, now);
  const look = "inline-flex shrink-0 items-center gap-1.5";
  if (state === "connecting") {
    return (
      <span className={cn(look, "text-muted-foreground")}>
        <Spinner /> Connecting
      </span>
    );
  }
  if (state === "failed" || problem || alerts) {
    const isLost = state === "failed" && kind !== "backups";
    return (
      <span className={cn(look, "font-medium text-warning")}>
        <LevelIcon level="warning" />
        {isLost ? "Not connected" : "Needs attention"}
      </span>
    );
  }
  if (token) {
    const isOver = Date.parse(token.endsAt) <= now;
    return (
      <span className={cn(look, "font-medium")}>
        <LevelIcon level="warning" />
        {isOver ? "Token has ended" : "Token ends soon"}
      </span>
    );
  }
  return (
    <span className={cn(look, "text-muted-foreground")}>
      <CircleCheckIcon aria-hidden className="size-4 text-primary" />
      Works
    </span>
  );
}
