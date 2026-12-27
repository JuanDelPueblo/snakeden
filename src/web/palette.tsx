import { listConnections } from "@/core/connection-list.ts";
import {
  BellIcon,
  InboxIcon,
  PencilIcon,
  KeyRoundIcon,
  PlugIcon,
  InfoIcon,
  MonitorIcon,
  PlusIcon,
  ServerIcon,
  XIcon,
} from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { DenState, RunState } from "@/core/types.ts";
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
import { open as openAddress, useCloseOnBack } from "@/web/navigation.ts";
import {
  addMachinePath,
  appPath,
  connectionPath,
  installPath,
  machinePath,
  vmPath,
} from "@/web/paths.ts";
import { findAppsOutdated, findOutdated } from "@/web/problems.ts";
import { isOff, type Tile, tilesOf } from "@/web/tiles.ts";
import {
  backupsSection,
  configSection,
  commandLineSection,
  settingsSection,
  visibleSections,
} from "@/web/routes.tsx";

type Entry = {
  /** Unique, and what cmdk keeps the selection by. */
  key: string;
  name: string;
  /** Other words that find it. */
  words: string[];
  icon: ReactNode;
  hint?: ReactNode;
  machine?: string;
  /** What Enter opens. */
  href: string;
  /** Its page in this app, when Enter opens something else. */
  details?: string;
  /** Set when Enter opens that page although one would expect the app itself. */
  leadsToDetails?: boolean;
};

export default function Palette({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [selected, setSelected] = useState("");
  const [search, setSearch] = useState("");
  const all = useEntries();
  const groups = useMemo(() => findEntries(all, search), [all, search]);
  const list = useRef<HTMLDivElement>(null);
  const firstKey = groups[0]?.entries[0]?.key ?? "";
  // The best match is what Enter opens. The list itself would keep the last selection.
  useEffect(() => {
    setSelected(firstKey);
    list.current?.scrollTo(0, 0);
  }, [search, firstKey]);
  const current = groups
    .flatMap(({ entries }) => entries)
    .find(({ key }) => key === selected);

  function handleOpenChange(next: boolean) {
    // The next search starts from nothing.
    if (!next) setSearch("");
    onOpenChange(next);
  }

  useCloseOnBack(open, () => handleOpenChange(false));

  function go(address: string) {
    handleOpenChange(false);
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
      onOpenChange={handleOpenChange}
      title="Search"
      description="Type a name and press Enter to open it."
      className="top-[max(calc(var(--top-chrome)+1rem),env(safe-area-inset-top))] sm:max-w-xl md:top-[14vh]"
    >
      <Command
        label="Search"
        value={selected}
        onValueChange={setSelected}
        onKeyDown={onKeyDown}
        // It would leave the groups in their order, so that Enter opens something that fits badly.
        shouldFilter={false}
      >
        <CommandInput
          placeholder="Search apps, machines and pages"
          value={search}
          onValueChange={setSearch}
          trailing={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Close search"
              onClick={() => handleOpenChange(false)}
              className="hidden text-muted-foreground max-sm:inline-flex pointer-coarse:inline-flex"
            >
              <XIcon />
            </Button>
          }
        />
        <CommandList ref={list} className="max-h-[min(26rem,60dvh)]">
          <CommandEmpty>No matches</CommandEmpty>
          {groups.map(({ heading, entries }) => (
            <CommandGroup key={heading} heading={heading}>
              {entries.map((entry) => (
                <CommandItem
                  key={entry.key}
                  value={entry.key}
                  onSelect={() => go(entry.href)}
                  className="min-h-10 gap-3 pointer-coarse:min-h-12"
                >
                  {entry.icon}
                  <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
                    {entry.leadsToDetails && (
                      <span className="sr-only">Details of </span>
                    )}
                    {entry.name}
                    {entry.machine && (
                      <span className="block text-xs font-normal text-muted-foreground">
                        {entry.machine}
                      </span>
                    )}
                  </span>
                  <span className="ml-auto flex shrink-0 items-center gap-2 text-muted-foreground">
                    {entry.hint}
                    {entry.details && (
                      // Not a button, because an option can't hold one. The keyboard has
                      // Shift+Enter for it.
                      <span
                        aria-hidden
                        title={`Details of ${entry.name}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          go(entry.details!);
                        }}
                        className="-my-1.5 -mr-1 flex min-h-9 cursor-pointer items-center gap-1 rounded-lg px-2 text-sm font-medium group-data-selected/command-item:bg-foreground/10 group-data-selected/command-item:text-foreground hover:bg-foreground/10 hover:text-foreground pointer-coarse:min-h-12"
                      >
                        <InfoIcon className="max-sm:hidden" />
                        Details
                      </span>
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

type Group = { heading: string; entries: Entry[] };

/** What fits, the best first. The group with the best entry comes first too. */
function findEntries(groups: Group[], search: string): Group[] {
  // The machine and its connection share a name. Show the extra lookup only when searching.
  if (search.trim() === "")
    return groups.filter((group) => group.heading !== "Connections");
  return groups
    .map(({ heading, entries }) => {
      const scored = entries
        .map((entry) => ({
          entry,
          score: match(search, [entry.name, ...entry.words]),
        }))
        .filter(({ score }) => score > 0)
        .sort((a, b) => b.score - a.score);
      return {
        heading,
        entries: scored.map(({ entry }) => entry),
        best: scored[0]?.score ?? 0,
      };
    })
    .filter(({ best }) => best > 0)
    .sort((a, b) => b.best - a.best);
}

function Key({ children }: { children: ReactNode }) {
  return (
    <kbd className="mr-1 rounded-sm bg-muted px-1.5 py-0.5 font-sans text-foreground">
      {children}
    </kbd>
  );
}

function useEntries(): Group[] {
  const apps = useDen("apps");
  const backups = useDen("backups");
  const bookmarks = useDen("bookmarks");
  const configSources = useDen("configSources");
  const connections = useDen("connections");
  const dens = useDen("dens");
  const machines = useDen("machines");
  const vms = useDen("vms");
  return useMemo(
    () =>
      listEntries({
        apps,
        backups,
        bookmarks,
        configSources,
        connections,
        dens,
        machines,
        vms,
      }),
    [apps, backups, bookmarks, configSources, connections, dens, machines, vms],
  );
}

function listEntries({
  apps = [],
  backups = [],
  bookmarks = [],
  configSources = [],
  connections = [],
  dens,
  machines = [],
  vms = [],
}: Partial<DenState>) {
  const machineName = (id: string) =>
    machines.find((machine) => machine.id === id)?.name ?? id;
  const isOffline = (id: string) =>
    machines.find((machine) => machine.id === id)?.online === false;
  const groups: Group[] = [
    {
      heading: "Apps",
      entries: apps.flatMap((app) => {
        const machine = machineName(app.machineId);
        const details = appPath(app.id);
        const isDead = (state: RunState) =>
          isOff(state, isOffline(app.machineId));
        const entry = (
          { name, icon, group, description, state = "unknown" }: Partial<Tile>,
          link?: string,
        ): Entry => ({
          key: `app ${app.id} ${link}`,
          name: name ?? app.name,
          leadsToDetails: isDead(state),
          words: [machine, app.name, group ?? "", description ?? ""],
          icon: <AppIcon name={name ?? app.name} src={icon} size="sm" />,
          machine,
          hint: ((state !== "running" && state !== "unknown") ||
            isOffline(app.machineId)) && (
            <StateBadge
              state={state}
              isOffline={isOffline(app.machineId)}
              isOld={findAppsOutdated(connections) !== undefined}
            />
          ),
          href: link && !isDead(state) ? link : details,
          details: link && !isDead(state) ? details : undefined,
        });
        const tiles = tilesOf(app);
        const opened = tiles.map((tile) => entry(tile, tile.url));
        const hasOwnTile = tiles.some(({ name }) => name === app.name);
        return hasOwnTile ? opened : [entry(app), ...opened];
      }),
    },
    {
      heading: "Links",
      entries: bookmarks.map(({ linkId, name, url, icon, group }) => ({
        key: linkId ? `link ${linkId}` : `bookmark ${url} ${name}`,
        name,
        words: [group ?? "", "link", "bookmark"],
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
        icon: <MonitorIcon aria-hidden className="mx-1" />,
        hint: (
          <StateBadge
            state={vm.state}
            isOffline={isOffline(vm.machineId)}
            isOld={findOutdated(vm.machineId, { connections }) !== undefined}
          />
        ),
        href: vmPath(vm.id),
      })),
    },
    {
      heading: "Connections",
      entries: listConnections({
        apps,
        backups,
        connections,
        dens,
        machines,
        vms,
      }).map(({ name, id, kind, machineId, purpose }) => ({
        key: `connection ${id}`,
        name: `${name} connection`,
        words: [kind, purpose, "test", "connections"],
        machine:
          kind === "backups" && machineId ? machineName(machineId) : undefined,
        icon: <PlugIcon aria-hidden className="mx-1" />,
        href: connectionPath(id),
      })),
    },
    {
      heading: "Pages",
      entries: [
        ...visibleSections(machines),
        { href: "/inbox", label: "Inbox", icon: InboxIcon },
        ...(backups.length > 0 ? [backupsSection] : []),
        ...(configSources.length > 0 ? [configSection] : []),
        settingsSection,
        // The main den has the rest.
        ...(dens?.role === "home"
          ? []
          : [
              { href: installPath(), label: "Install app", icon: PlusIcon },
              { href: "/home/edit", label: "Edit Home", icon: PencilIcon },
              { href: "/settings/access", label: "Access", icon: KeyRoundIcon },
              {
                href: "/settings/notifications",
                label: "Notification settings",
                icon: BellIcon,
              },
              commandLineSection,
              { href: addMachinePath, label: "Add machine", icon: PlusIcon },
            ]),
      ].map(({ href, label, icon: Icon }) => ({
        key: `page ${href}`,
        name: label,
        words: [
          "page",
          ...(href === "/inbox"
            ? ["notifications", "unread", "messages"]
            : href === "/settings/access"
              ? ["login", "password", "passkey", "settings"]
              : href === "/settings/notifications"
                ? ["notifications", "alerts", "topics"]
                : href === "/settings"
                  ? ["general", "device"]
                  : []),
        ],
        icon: <Icon aria-hidden className="mx-1" />,
        href,
      })),
    },
  ];
  return groups.filter(({ entries }) => entries.length > 0);
}
