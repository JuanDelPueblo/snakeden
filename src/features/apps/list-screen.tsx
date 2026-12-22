import { cn } from "cn";
import { BoxesIcon, PlusIcon } from "lucide-react";
import { useDeferredValue, useState } from "react";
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
import { useDen } from "@/web/live.ts";
import { match } from "@/web/match.ts";
import { installPath } from "@/web/paths.ts";
import { AppRow } from "./app-row.tsx";
import { needsAttention } from "./describe.ts";
import { Leftovers } from "./install/leftovers.tsx";
import { canInstall } from "./install/load.ts";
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

export default function AppsScreen() {
  const apps = useDen("apps");
  const isPossible = useDen("machines")?.some(canInstall);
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
                  action={isPossible && <InstallLink look="default" />}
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
      <Leftovers />
    </>
  );
}

const InstallLink = ({ look }: { look: "default" | "outline" }) => (
  <Link href={installPath()} className={cn(buttonVariants({ variant: look }))}>
    <PlusIcon />
    Install app
  </Link>
);

function AppList({ apps }: { apps: App[] }) {
  const machines = useDen("machines") ?? [];
  // The filters are part of the address, so that they are still there after a look at one app.
  const [filters, setFilters] = useSearchParams();
  const search = filters.get("q") ?? "";
  const wanted = useDeferredValue(search.trim());
  const machineId = filters.get("machine") ?? "";
  const show = filters.get("show") ?? "";
  const view = Object.hasOwn(views, show) ? views[show as View] : undefined;

  // An app that was just updated stays in the list, or the next one would jump under the finger.
  const [kept, setKept] = useState({ show, ids: new Set<string>() });
  if (kept.show !== show) setKept({ show, ids: new Set() });

  const machineName = (id: string) =>
    machines.find((machine) => machine.id === id)?.name ?? id;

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
        machineName(app.machineId),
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
    <div className="relative">
      <PageHeader
        title="Apps"
        description={
          <span role="status">
            {isFiltered ? `${shown.length} of ${total}` : total}
          </span>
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
      {machines.some(canInstall) && (
        // At the top where there is room, but the keyboard still gets to the filter first.
        <div className="mb-3 grid sm:absolute sm:top-0 sm:right-0 sm:mb-0">
          <InstallLink look="outline" />
        </div>
      )}
      <Card>
        {shown.length > 0 ? (
          <List label="Apps">
            {shown.map((app) => (
              <AppRow
                key={app.id}
                app={app}
                machine={machines.find(({ id }) => id === app.machineId)}
                pattern={searchPattern(wanted)}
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
    </div>
  );
}
