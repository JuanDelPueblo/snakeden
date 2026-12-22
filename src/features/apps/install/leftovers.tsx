import { cn } from "cn";
import { Link } from "wouter";
import type { Install, Machine } from "@/core/types.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import { formatBytes } from "@/web/format.ts";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { appPath } from "@/web/paths.ts";
import { useAppsOutdated } from "@/web/problems.ts";
import { useRemoval } from "./use-removal.tsx";

/** What isn't an app yet or not anymore, below the list of all apps. */
export function Leftovers() {
  const installs = useDen("installs") ?? [];
  const machines = useDen("machines") ?? [];
  const groups = [
    {
      title: "Unfinished installs",
      entries: installs.filter(
        ({ state }) => state === "installing" || state === "unfinished",
      ),
    },
    {
      title: "Unfinished removals",
      entries: installs.filter(({ state }) => state === "removing"),
    },
    {
      title: "Kept data",
      entries: installs.filter(({ state }) => state === "kept"),
    },
  ];
  return groups.map(
    ({ title, entries }) =>
      entries.length > 0 && (
        <SectionCard key={title} title={title} padded={false} className="mt-4">
          <List>
            {entries.map((install) => (
              <Leftover
                key={install.id}
                install={install}
                machine={machines.find(({ id }) => id === install.machineId)}
              />
            ))}
          </List>
        </SectionCard>
      ),
  );
}

function Leftover({
  install,
  machine,
}: {
  install: Install;
  machine?: Machine;
}) {
  const { id, name, icon, state, dataBytes } = install;
  const { pending, deleteData } = useRemoval(install);
  const running = useRunningOperation(id);
  const isOutdated = useAppsOutdated() !== undefined;
  const isBusy = running !== undefined || state === "installing";
  return (
    <ListRow
      href={appPath(id)}
      icon={<AppIcon name={name} src={icon} />}
      title={name}
      detail={[
        machine?.name ?? install.machineId,
        dataBytes !== undefined && formatBytes(dataBytes),
      ]
        .filter(Boolean)
        .join(" · ")}
      trailing={
        // The row is a link, and this has to lie above it.
        <div className="relative z-10 max-sm:my-1">
          {isBusy ? (
            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
              <Spinner className="text-primary" />
              {running?.action === "remove" ? "Removing" : "Installing"}
            </span>
          ) : state === "kept" ? (
            <Button
              size="sm"
              variant="outline"
              aria-label={`Delete data of ${name}`}
              disabled={pending || isOutdated || machine?.online === false}
              focusableWhenDisabled
              onClick={deleteData}
            >
              {pending && <Spinner />}
              Delete data
            </Button>
          ) : (
            <Link
              href={appPath(id)}
              aria-label={`${state === "removing" ? "Continue removing" : "Continue install of"} ${name}`}
              className={cn(buttonVariants({ size: "sm", variant: "outline" }))}
            >
              {state === "removing" ? "Continue removing" : "Continue install"}
            </Link>
          )}
        </div>
      }
    />
  );
}
