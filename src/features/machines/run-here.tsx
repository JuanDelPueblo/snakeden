import { cn } from "cn";
import { BoxesIcon, MonitorIcon, PlusIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "wouter";
import { doing } from "@/core/change-words.ts";
import type { App, RunState, Vm } from "@/core/types.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { LastSeen, NoneLoaded } from "@/web/components/outdated-note.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { StateBadge } from "@/web/components/state-badge.tsx";
import { buttonVariants } from "@/web/components/ui/button.tsx";
import { formatVmSize } from "@/web/format.ts";
import { useRunningOperation } from "@/web/live.ts";
import { appPath, installPath, vmPath } from "@/web/paths.ts";
import { type Outdated, useAppsOutdated } from "@/web/problems.ts";

/** The apps of a machine, close together. One that simply runs has nothing to say but its name. */
export function AppsHere({
  apps,
  isOffline,
  canInstall,
}: {
  apps: App[] | undefined;
  isOffline: boolean;
  canInstall: boolean;
}) {
  const outdated = useAppsOutdated();
  if (!apps) return <CardSkeleton cards={1} />;
  const sorted = apps.toSorted((a, b) => a.name.localeCompare(b.name));
  return (
    <SectionCard
      title="Apps"
      description={
        apps.length > 0 && outdated && <LastSeen outdated={outdated} />
      }
      padded={false}
    >
      {apps.length === 0 && (
        <div className="pt-3 pb-4">
          <NoneLoaded what="apps">
            <EmptyState
              icon={<BoxesIcon />}
              title="No apps on this machine"
              action={
                canInstall && (
                  <Link href={installPath()} className={buttonVariants()}>
                    <PlusIcon />
                    Install app
                  </Link>
                )
              }
            />
          </NoneLoaded>
        </div>
      )}
      {apps.length > 0 && (
        <ShowMore items={sorted} limit={24} what="apps">
          {(shown) => (
            <ul className="-mx-2 grid grid-cols-1 pt-2 pb-2 @[20rem]:grid-cols-2">
              {shown.map((app) => (
                <Row
                  key={app.id}
                  id={app.id}
                  href={appPath(app.id)}
                  icon={
                    <AppIcon
                      name={app.name}
                      src={app.icon}
                      size="sm"
                      className="size-6"
                    />
                  }
                  name={app.name}
                  state={app.state}
                  isOffline={isOffline}
                  isOld={outdated !== undefined}
                  isShort
                  hideUsual
                />
              ))}
            </ul>
          )}
        </ShowMore>
      )}
    </SectionCard>
  );
}

export function VmsHere({
  vms,
  seen,
  outdated,
}: {
  vms: Vm[];
  seen: ReactNode;
  outdated?: Outdated;
}) {
  if (vms.length === 0) return null;
  return (
    <SectionCard title="VMs" description={seen} padded={false}>
      <ShowMore items={vms} limit={6} what="VMs">
        {(shown) => (
          <ul className="-mx-2 pt-2 pb-2">
            {shown.map((vm) => (
              <Row
                key={vm.id}
                id={vm.id}
                href={vmPath(vm.id)}
                icon={
                  <MonitorIcon
                    aria-hidden
                    className="size-4 shrink-0 text-muted-foreground"
                  />
                }
                name={vm.name}
                detail={formatVmSize(vm)}
                state={vm.state}
                isOffline={outdated?.reason === "offline"}
                isOld={outdated !== undefined}
                hideUsual
              />
            ))}
          </ul>
        )}
      </ShowMore>
    </SectionCard>
  );
}

function Row({
  id,
  href,
  icon,
  name,
  detail,
  isShort = false,
  hideUsual = false,
  ...state
}: {
  id: string;
  href: string;
  icon?: ReactNode;
  name: string;
  detail?: string;
  state: RunState;
  isOffline: boolean;
  isOld: boolean;
  /** In a narrow card, shows only the sign. */
  isShort?: boolean;
  /** Leaves out the state when it is running or the machine is offline. */
  hideUsual?: boolean;
}) {
  const operation = useRunningOperation(id);
  const isChanging = operation !== undefined && !state.isOffline;
  // The top of the page says already that the machine is offline.
  const isUsual = state.state === "running" || state.isOffline;
  const wordLook = cn(isShort && "@max-lg:sr-only");
  return (
    <li className="min-w-0">
      <Link
        href={href}
        className="flex min-h-9 items-center gap-2 rounded-lg px-2 py-1.5 transition-colors outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring active:bg-active pointer-coarse:min-h-11"
      >
        {icon}
        {detail ? (
          <span className="min-w-0 grow">
            <span className="block truncate font-medium" title={name}>
              {name}
            </span>
            <span className="block truncate text-compact text-muted-foreground">
              {detail}
            </span>
          </span>
        ) : (
          <span className="min-w-0 grow truncate" title={name}>
            {name}
          </span>
        )}
        {isChanging ? (
          <span className="inline-flex shrink-0 items-center gap-1.5 text-muted-foreground">
            <Spinner className="text-primary" />
            <span className={wordLook}>{doing(operation)}</span>
          </span>
        ) : (
          (!hideUsual || !isUsual) && (
            <StateBadge
              {...state}
              className="shrink-0 rounded-none bg-transparent p-0"
              wordClassName={wordLook}
            />
          )
        )}
      </Link>
    </li>
  );
}
