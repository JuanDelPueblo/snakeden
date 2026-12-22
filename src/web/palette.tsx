import { InfoIcon, ServerIcon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useMemo, useState } from "react";
import type { DenState } from "@/core/types.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { StateBadge } from "@/web/components/state-badge.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/web/components/ui/command.tsx";
import { useDen } from "@/web/live.ts";
import { match } from "@/web/match.ts";
import { open as openAddress } from "@/web/navigation.ts";
import { appPath, machinePath, vmPath } from "@/web/paths.ts";
import { type Tile, tilesOf } from "@/web/tiles.ts";
import { settingsSection, visibleSections } from "@/web/routes.tsx";

type Entry = {
  /** Unique, and what cmdk keeps the selection by. */
  key: string;
  name: string;
  /** Other words that find it. */
  words: string[];
  icon: ReactNode;
  hint?: ReactNode;
  /** What Enter opens. */
  href: string;
  /** Its page in this app, when Enter opens something else. */
  details?: string;
};

export default function Palette({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [selected, setSelected] = useState("");
  const groups = useEntries();
  const current = groups
    .flatMap(({ entries }) => entries)
    .find(({ key }) => key === selected);

  function go(address: string) {
    onOpenChange(false);
    openAddress(address);
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Enter" && event.shiftKey && current?.details) {
      event.preventDefault();
      go(current.details);
    }
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Search"
      description="Type a name and press Enter to open it."
      className="top-[max(1rem,env(safe-area-inset-top))] sm:max-w-xl md:top-[14vh]"
    >
      <Command
        label="Search"
        value={selected}
        onValueChange={setSelected}
        onKeyDown={onKeyDown}
        filter={match}
      >
        <CommandInput placeholder="Search apps, machines and pages" />
        <CommandList className="max-h-[min(26rem,60dvh)]">
          <CommandEmpty>No matches</CommandEmpty>
          {groups.map(({ heading, entries }) => (
            <CommandGroup key={heading} heading={heading}>
              {entries.map((entry) => (
                <CommandItem
                  key={entry.key}
                  value={entry.key}
                  keywords={[entry.name, ...entry.words]}
                  onSelect={() => go(entry.href)}
                  className="min-h-10 gap-3 pointer-coarse:min-h-12"
                >
                  {entry.icon}
                  <span className="min-w-0 truncate font-medium">
                    {entry.name}
                  </span>
                  <span className="ml-auto flex shrink-0 items-center gap-2 text-muted-foreground">
                    {entry.hint}
                    {entry.details && (
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        tabIndex={-1}
                        aria-label={`Details of ${entry.name}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          go(entry.details!);
                        }}
                      >
                        <InfoIcon />
                      </Button>
                    )}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          ))}
        </CommandList>
        <p className="flex h-9 items-center gap-4 border-t px-3 text-xs text-muted-foreground pointer-coarse:hidden">
          <span>
            <Key>Enter</Key> Open
          </span>
          {current?.details && (
            <span>
              <Key>Shift Enter</Key> Details
            </span>
          )}
        </p>
      </Command>
    </CommandDialog>
  );
}

function Key({ children }: { children: ReactNode }) {
  return (
    <kbd className="mr-1 rounded-sm bg-muted px-1.5 py-0.5 font-sans text-foreground">
      {children}
    </kbd>
  );
}

function useEntries(): { heading: string; entries: Entry[] }[] {
  const apps = useDen("apps");
  const bookmarks = useDen("bookmarks");
  const machines = useDen("machines");
  const vms = useDen("vms");
  return useMemo(
    () => listEntries({ apps, bookmarks, machines, vms }),
    [apps, bookmarks, machines, vms],
  );
}

function listEntries({
  apps = [],
  bookmarks = [],
  machines = [],
  vms = [],
}: Partial<DenState>) {
  const machineName = (id: string) =>
    machines.find((machine) => machine.id === id)?.name ?? id;
  const groups: { heading: string; entries: Entry[] }[] = [
    {
      heading: "Apps",
      entries: apps.flatMap((app) => {
        const machine = machineName(app.machineId);
        const details = appPath(app.id);
        const entry = (
          { name, icon, group, description, state = "unknown" }: Partial<Tile>,
          link?: string,
        ): Entry => ({
          key: `app ${app.id} ${link}`,
          name: name ?? app.name,
          words: [machine, app.name, group ?? "", description ?? ""],
          icon: <AppIcon name={name ?? app.name} src={icon} size="sm" />,
          hint:
            state === "running" || state === "unknown" ? (
              <span className="hidden sm:inline">{machine}</span>
            ) : (
              <StateBadge state={state} />
            ),
          href: link ?? details,
          details: link && details,
        });
        const tiles = tilesOf(app);
        const opened = tiles.map((tile) => entry(tile, tile.url));
        const hasOwnTile = tiles.some(({ name }) => name === app.name);
        return hasOwnTile ? opened : [entry(app), ...opened];
      }),
    },
    {
      heading: "Bookmarks",
      entries: bookmarks.map(({ name, url, icon, group }) => ({
        key: `bookmark ${url} ${name}`,
        name,
        words: [group ?? ""],
        icon: <AppIcon name={name} src={icon} size="sm" />,
        href: url,
      })),
    },
    {
      heading: "Machines",
      entries: machines.map(({ id, name }) => ({
        key: `machine ${id}`,
        name,
        words: ["machine", "server"],
        icon: <ServerIcon aria-hidden className="mx-1" />,
        href: machinePath(id),
      })),
    },
    {
      heading: "VMs",
      entries: vms.map((vm) => ({
        key: `vm ${vm.id}`,
        name: vm.name,
        words: ["vm", machineName(vm.machineId)],
        icon: <AppIcon name={vm.name} size="sm" />,
        hint: <StateBadge state={vm.state} />,
        href: vmPath(vm.id),
      })),
    },
    {
      heading: "Pages",
      entries: [...visibleSections(machines), settingsSection].map(
        ({ href, label, icon: Icon }) => ({
          key: `page ${href}`,
          name: label,
          words: ["page"],
          icon: <Icon aria-hidden className="mx-1" />,
          href,
        }),
      ),
    },
  ];
  return groups.filter(({ entries }) => entries.length > 0);
}
