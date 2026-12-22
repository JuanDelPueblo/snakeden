import {
  BoxesIcon,
  CheckIcon,
  ChevronDownIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useDeferredValue, useState } from "react";
import { useSearchParams } from "wouter";
import type { App } from "@/core/types.ts";
import { List } from "@/web/components/list.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu.tsx";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/web/components/ui/input-group.tsx";
import { useDen } from "@/web/live.ts";
import { match } from "@/web/match.ts";
import { AppRow } from "./app-row.tsx";
import { needsAttention, partsOf } from "./describe.ts";
import { searchPattern } from "./log-text.ts";

const views = {
  attention: {
    label: "Needs attention",
    shows: needsAttention,
    none: "Nothing needs attention",
  },
  updates: {
    label: "Updates",
    shows: (app: App) => app.updateAvailable,
    none: "Every app is up to date",
  },
};
type View = keyof typeof views;

export default function AppsScreen() {
  const apps = useDen("apps");
  return (
    <>
      {apps && apps.length > 0 ? (
        <AppList apps={apps} />
      ) : (
        <>
          <PageHeader title="Apps" />
          <Card>
            {apps ? (
              <EmptyState icon={<BoxesIcon />} title="No apps yet" />
            ) : (
              <ListSkeleton rows={8} />
            )}
          </Card>
        </>
      )}
    </>
  );
}

function Card({ children }: { children: ReactNode }) {
  return (
    <div className="overflow-clip rounded-2xl border bg-card text-card-foreground">
      {children}
    </div>
  );
}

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
      return wanted === "" || match("", wanted, words) > 0;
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
      />
      {(apps.length > 1 || isFiltered) && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <InputGroup className="h-9 w-auto min-w-0 grow basis-36 bg-card sm:max-w-72 pointer-coarse:h-10">
            <InputGroupInput
              aria-label="Filter apps"
              placeholder="Filter apps"
              enterKeyHint="done"
              autoComplete="off"
              spellCheck={false}
              value={search}
              onChange={(event) => setFilter("q", event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") setFilter("q", "");
                if (event.key === "Enter") event.currentTarget.blur();
              }}
            />
            <InputGroupAddon>
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            {search && (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  size="icon-xs"
                  aria-label="Clear the filter"
                  onClick={() => setFilter("q", "")}
                >
                  <XIcon />
                </InputGroupButton>
              </InputGroupAddon>
            )}
          </InputGroup>
          {(hosts.length > 1 || machineId) && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="outline"
                    className="h-9 min-w-0 bg-card pointer-coarse:h-10"
                    aria-label={`Machine: ${machineId ? machineName(machineId) : "all"}`}
                  />
                }
              >
                <span className="max-w-28 truncate sm:max-w-56">
                  {machineId ? machineName(machineId) : "All machines"}
                </span>
                <ChevronDownIcon className="text-muted-foreground" />
              </DropdownMenuTrigger>
              <DropdownMenuContent className="w-auto max-w-72 min-w-44">
                <DropdownMenuRadioGroup
                  value={machineId}
                  onValueChange={(id: string) => setFilter("machine", id)}
                >
                  <DropdownMenuRadioItem
                    closeOnClick
                    value=""
                    className="pointer-coarse:min-h-10"
                  >
                    All machines
                  </DropdownMenuRadioItem>
                  {hosts.map(({ id, name }) => (
                    <DropdownMenuRadioItem
                      closeOnClick
                      key={id}
                      value={id}
                      className="pointer-coarse:min-h-10"
                    >
                      {name}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {/* On a phone, these go below. */}
          <div className="flex basis-full gap-2 empty:hidden sm:basis-auto">
            {(Object.keys(views) as View[]).map((key) => {
              const { label, shows } = views[key];
              const count = apps.filter(shows).length;
              const pressed = show === key;
              if (count === 0 && !pressed) return null;
              return (
                <Button
                  key={key}
                  variant="outline"
                  aria-pressed={pressed}
                  onClick={() => setFilter("show", pressed ? "" : key)}
                  className="h-9 bg-card aria-pressed:border-primary aria-pressed:bg-accent aria-pressed:text-accent-foreground pointer-coarse:h-10"
                >
                  {pressed && <CheckIcon />}
                  {label}
                  <span className="text-muted-foreground in-aria-pressed:text-inherit">
                    {count}
                  </span>
                </Button>
              );
            })}
          </div>
        </div>
      )}
      <Card>
        {shown.length > 0 ? (
          <List label="Apps">
            {shown.map((app) => (
              <AppRow
                key={app.id}
                app={app}
                machine={machineName(app.machineId)}
                pattern={searchPattern(wanted)}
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
