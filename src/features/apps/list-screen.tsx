import { BoxesIcon, PlusIcon, RefreshCwIcon } from "lucide-react";
import {
  startTransition,
  useDeferredValue,
  useEffect,
  useMemo,
  useState,
} from "react";
import { Link, useSearchParams } from "wouter";
import type { App } from "@/core/types.ts";
import { partsOf } from "@/web/apps.ts";
import { Choice } from "@/web/components/choice.tsx";
import { FilterButton } from "@/web/components/filter-button.tsx";
import { List } from "@/web/components/list.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import {
  AppsOutdatedNote,
  NoneLoaded,
} from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { SearchField } from "@/web/components/search-field.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import { useIsHome } from "@/web/dens.ts";
import { useDen } from "@/web/live.ts";
import { useAction } from "@/web/api.ts";
import { Spinner } from "@/web/components/spinner.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { useAppsOutdated } from "@/web/problems.ts";
import { match } from "@/web/match.ts";
import { cameWithBack } from "@/web/navigation.ts";
import { installPath } from "@/web/paths.ts";
import { AppRow } from "./app-row.tsx";
import { needsAttention } from "./describe.ts";
import { searchPattern } from "./log-text.ts";

const views = {
  attention: {
    label: "Needs attention",
    shows: needsAttention,
    none: "Nothing needs attention",
  },
  updates: {
    label: "Updates",
    shows: (app: App) => app.updateAvailable || app.updates !== undefined,
    none: "Every app is up to date",
  },
};
type View = keyof typeof views;

/** More than fit on a screen. A phone can need a second for hundreds, so the others follow. */
const firstRows = 30;

export default function AppsScreen() {
  const apps = useDen("apps");
  return (
    <>
      {apps && apps.length > 0 ? (
        <AppList apps={apps} />
      ) : (
        <>
          <PageHeader title="Apps" />
          {apps ? (
            <NoneLoaded what="apps">
              <Card>
                <EmptyState
                  icon={<BoxesIcon />}
                  title="No apps yet"
                  action={<InstallLink />}
                />
              </Card>
            </NoneLoaded>
          ) : (
            <Card>
              <ListSkeleton rows={8} />
            </Card>
          )}
        </>
      )}
    </>
  );
}

/** Machines look by themselves too, a few times a day. */
function CheckButton() {
  const { run, pending } = useAction<{ count: number }>(
    "/api/apps/check-updates",
  );
  const isOutdated = useAppsOutdated() !== undefined;
  // Only the main den can write to Git.
  if (useIsHome()) return null;
  return (
    <Button
      variant="outline"
      className="max-[24rem]:h-auto max-[24rem]:min-h-11 max-[24rem]:leading-tight max-[24rem]:whitespace-normal"
      disabled={pending || isOutdated}
      focusableWhenDisabled
      onClick={async () => {
        const reply = await run();
        if (!reply) return;
        const { count } = reply;
        toast.add({
          type: "success",
          title:
            count === 0
              ? views.updates.none
              : count === 1
                ? "1 app has an update"
                : `${count} apps have updates`,
        });
      }}
    >
      {pending ? <Spinner /> : <RefreshCwIcon />}
      Check for updates
    </Button>
  );
}

function InstallLink() {
  // Only the main den can write to Git.
  if (useIsHome()) return null;
  return (
    <Link href={installPath()} className={buttonVariants()}>
      <PlusIcon />
      Install app
    </Link>
  );
}

function AppList({ apps }: { apps: App[] }) {
  const machines = useDen("machines") ?? [];
  // The filters are part of the address, so that they are still there after a look at one app.
  const [filters, setFilters] = useSearchParams();
  const search = filters.get("q") ?? "";
  const wanted = useDeferredValue(search.trim());
  const pattern = useMemo(() => searchPattern(wanted), [wanted]);
  const machineId = filters.get("machine") ?? "";
  const show = filters.get("show") ?? "";
  const view = Object.hasOwn(views, show) ? views[show as View] : undefined;

  // An app that was just updated stays in the list, or the next one would jump under the finger.
  const [kept, setKept] = useState({ show, ids: new Set<string>() });
  if (kept.show !== show) setKept({ show, ids: new Set() });

  const [isWhole, setIsWhole] = useState(cameWithBack);
  useEffect(() => startTransition(() => setIsWhole(true)), []);

  const machineOf = (app: App) =>
    machines.find(({ id }) => id === app.machineId);
  const machineName = (app: App) => machineOf(app)?.name ?? app.machineId;

  function setFilter(name: string, value: string) {
    setFilters(
      (before) => {
        const next = new URLSearchParams(before);
        if (value) next.set(name, value);
        else next.delete(name);
        return next;
      },
      { replace: true },
    );
  }

  const shown = apps
    .filter((app) => {
      if (machineId && app.machineId !== machineId) return false;
      if (view && !kept.ids.has(app.id)) {
        if (!view.shows(app)) return false;
        kept.ids.add(app.id);
      }
      const parts = partsOf(app).map(({ label }) => label);
      const words = [
        app.name,
        ...parts,
        app.group ?? "",
        app.description ?? "",
        machineName(app),
      ];
      return wanted === "" || match(wanted, words) > 0;
    })
    .sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));

  const hosts = machines.filter(({ id }) =>
    apps.some((app) => app.machineId === id),
  );
  const isFiltered = wanted !== "" || machineId !== "" || view !== undefined;
  const total = `${apps.length} ${apps.length === 1 ? "app" : "apps"}`;

  return (
    <>
      <PageHeader
        title="Apps"
        description={
          <span role="status">
            {isFiltered ? `${shown.length} of ${total}` : total}
          </span>
        }
        actions={
          <>
            <CheckButton />
            <InstallLink />
          </>
        }
      />
      <AppsOutdatedNote className="mb-3" />
      {(apps.length > 1 || isFiltered) && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <SearchField
            label="Filter apps"
            value={search}
            onChange={(value) => setFilter("q", value)}
            className="sm:max-w-72"
          />
          {(hosts.length > 1 || machineId) && (
            <Choice
              label="Machine"
              all="All machines"
              options={hosts}
              value={machineId}
              onChange={(id) => setFilter("machine", id)}
            />
          )}
          {/* On a phone, these go below. */}
          <div className="flex basis-full gap-2 empty:hidden sm:basis-auto">
            {(Object.keys(views) as View[]).map((key) => {
              const { label, shows } = views[key];
              const count = apps.filter(shows).length;
              const pressed = show === key;
              if (count === 0 && !pressed) return null;
              return (
                <FilterButton
                  key={key}
                  pressed={pressed}
                  onChange={(next) => setFilter("show", next ? key : "")}
                  count={count}
                >
                  {label}
                </FilterButton>
              );
            })}
          </div>
        </div>
      )}
      <Card>
        {shown.length > 0 ? (
          <List label="Apps">
            {(isWhole ? shown : shown.slice(0, firstRows)).map((app) => (
              <AppRow
                key={app.id}
                app={app}
                machineName={machineName(app)}
                isOffline={machineOf(app)?.online === false}
                pattern={pattern}
                explainsUpdate={show === "updates"}
              />
            ))}
          </List>
        ) : (
          <EmptyState
            icon={<BoxesIcon />}
            title={view && !wanted && !machineId ? view.none : "No apps match"}
            action={
              <Button
                variant="outline"
                onClick={() => setFilters({}, { replace: true })}
              >
                Show all apps
              </Button>
            }
          />
        )}
      </Card>
    </>
  );
}
