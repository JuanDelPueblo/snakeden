import {
  ArrowRightIcon,
  ArrowUpRightIcon,
  BellIcon,
  CircleCheckIcon,
  PaperclipIcon,
} from "lucide-react";
import { cn } from "cn";
import type { ReactNode } from "react";
import { Link } from "wouter";
import { LevelIcon } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { buttonVariants } from "@/web/components/ui/button.tsx";
import { useDen } from "@/web/live.ts";
import { appPath, backupsPath, machinePath, vmPath } from "@/web/paths.ts";
import { useProblems } from "@/web/problems.ts";
import { findLinks } from "./links.ts";
import type { Notification } from "./shared.ts";

/** Colour is for problems that still exist, or that nobody has read about. */
export function NotificationIcon({
  notification: { level, read, resolvedAt },
}: {
  notification: Notification;
}) {
  if (resolvedAt) {
    return (
      <CircleCheckIcon
        aria-hidden
        className="size-4 shrink-0 text-muted-foreground"
      />
    );
  }
  if (level !== "info") {
    return (
      <LevelIcon
        level={level}
        className={cn(read && "text-muted-foreground")}
      />
    );
  }
  return (
    <BellIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
  );
}

/** The whole text, and everything that can be opened from it. */
export function NotificationContent({
  notification,
}: {
  notification: Notification;
}) {
  const { text, tags, resolvedAt, url, links, attachment } = notification;
  return (
    <div className="flex flex-col gap-3">
      {text && (
        <p className="max-w-prose whitespace-pre-line [overflow-wrap:anywhere]">
          {findLinks(text).map((piece, index) =>
            piece.url ? (
              <a
                key={index}
                href={piece.url}
                target="_blank"
                rel="noreferrer"
                // Text before it may be turned around, which must not change how the address looks.
                className="text-primary underline underline-offset-3 [unicode-bidi:isolate]"
              >
                {piece.text}
              </a>
            ) : (
              piece.text
            ),
          )}
        </p>
      )}
      {resolvedAt && (
        <p className="text-muted-foreground">
          Resolved <RelativeTime at={resolvedAt} />
        </p>
      )}
      {tags && <p className="text-muted-foreground">Tags: {tags.join(", ")}</p>}
      <div className="flex flex-wrap gap-2 empty:hidden">
        <SubjectLink notification={notification} />
        {url && <OutsideLink url={url}>Open {new URL(url).host}</OutsideLink>}
        {links?.map((link, index) => (
          <OutsideLink key={index} url={link.url}>
            {link.label}
          </OutsideLink>
        ))}
        {attachment && (
          <OutsideLink url={attachment.url} icon={<PaperclipIcon />}>
            {attachment.label}
          </OutsideLink>
        )}
      </div>
    </div>
  );
}

/** Where to find more about news that is about no app or machine. */
const pages: Record<string, { href: string; name: string }> = {
  operations: { href: "/activity/history", name: "changes" },
  automations: { href: "/automations", name: "automations" },
  machines: { href: "/settings/notifications", name: "notification settings" },
  critical: { href: "/settings/notifications", name: "notification settings" },
  alerts: { href: "/settings/notifications", name: "notification settings" },
};

const linkLook = cn(
  buttonVariants({ variant: "outline" }),
  "h-auto min-h-8 max-w-full py-1 whitespace-normal [overflow-wrap:anywhere] pointer-coarse:min-h-10",
);

/**
 * The place that the same problem leads to in the lists, while it lasts. Then the app or machine that it is
 * about, while the den still knows it, or else the page about it. What the title leaves out is there.
 */
function SubjectLink({
  notification: { alertId, appId, machineId, source },
}: {
  notification: Notification;
}) {
  const problem = useProblems().find(({ id }) => id === `alert ${alertId}`);
  const app = useDen("apps")?.find(({ id }) => id === appId);
  const machine = useDen("machines")?.find(({ id }) => id === machineId);
  const vms = useDen("vms");
  const vm = vms?.find(({ id }) => vmPath(id) === problem?.href);
  const isIn = (page: string) => problem?.href.split("#")[0] === page;
  const subject =
    problem && isIn(backupsPath)
      ? { href: problem.href, name: "backups" }
      : problem &&
          (isIn("/storage") ||
            (machine && isIn(machinePath(machine.id, "storage"))))
        ? { href: problem.href, name: "storage" }
        : problem && vm
          ? { href: problem.href, name: vm.name }
          : problem && machine && /^\/machines\//.test(problem.href)
            ? { href: problem.href, name: machine.name }
            : app
              ? { href: appPath(app.id), name: app.name }
              : machine
                ? { href: machinePath(machine.id), name: machine.name }
                : pages[source];
  if (!subject) return null;
  return (
    <Link href={subject.href} className={linkLook}>
      Open {subject.name}
      <ArrowRightIcon aria-hidden />
    </Link>
  );
}

function OutsideLink({
  url,
  icon,
  children,
}: {
  url: string;
  icon?: ReactNode;
  children: ReactNode;
}) {
  return (
    <a href={url} target="_blank" rel="noreferrer" className={linkLook}>
      {icon}
      {children}
      <ArrowUpRightIcon aria-hidden />
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}
