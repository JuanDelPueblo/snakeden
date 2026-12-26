import {
  ActivityIcon,
  ArchiveIcon,
  BoxesIcon,
  GitCompareArrowsIcon,
  HardDriveIcon,
  HouseIcon,
  type LucideIcon,
  MonitorIcon,
  ServerIcon,
  SettingsIcon,
  TerminalIcon,
  WorkflowIcon,
} from "lucide-react";
import { type ComponentType, lazy } from "react";
import type { Capability, Machine } from "@/core/types.ts";
import { loadPart } from "@/web/pwa.ts";

type Screen = () => Promise<{ default: ComponentType }>;

/**
 * Every page of the app. A feature adds its screen here in one line and exports it as the default
 * from its file. A screen reads the parts of its address with wouter's `useParams`, already decoded.
 */
const screens: Record<string, Screen> = {
  "/": () => import("@/features/home/screen.tsx"),
  "/home/edit": () => import("@/features/home/edit-screen.tsx"),
  "/machines": () => import("@/features/machines/list-screen.tsx"),
  "/machines/add": () => import("@/features/machines/add-screen.tsx"),
  "/machines/:machine/:view?": () => import("@/features/machines/screen.tsx"),
  "/apps": () => import("@/features/apps/list-screen.tsx"),
  "/apps/:machine/:name": () => import("@/features/apps/app-screen.tsx"),
  "/apps/:machine/:name/settings": () =>
    import("@/features/apps/settings-screen.tsx"),
  "/install": () => import("@/features/apps/install/catalog-screen.tsx"),
  "/install/:template": () =>
    import("@/features/apps/install/install-screen.tsx"),
  "/storage": () => import("@/features/storage/screen.tsx"),
  "/storage/backups": () => import("@/features/backups/screen.tsx"),
  "/storage/backups/add": () => import("@/features/backups/add-screen.tsx"),
  "/storage/backups/select": () =>
    import("@/features/backups/selection-screen.tsx"),
  "/storage/backups/vm": () => import("@/features/backups/vm-copy-screen.tsx"),
  "/storage/backups/restore": () =>
    import("@/features/backups/restore-screen.tsx"),
  "/storage/shares/add": () => import("@/features/storage/share-screen.tsx"),
  "/storage/shares/change": () => import("@/features/storage/share-screen.tsx"),
  "/vms/add": () => import("@/features/vms/add-screen.tsx"),
  "/vms/:machine/:name/settings": () =>
    import("@/features/vms/settings-screen.tsx"),
  "/vms/:machine/:name/console": () =>
    import("@/features/vms/console-screen.tsx"),
  "/vms/:machine?/:name?": () => import("@/features/vms/screen.tsx"),
  "/automations": () => import("@/features/automations/screen.tsx"),
  "/automations/add": () => import("@/features/automations/edit-screen.tsx"),
  "/automations/change": () => import("@/features/automations/edit-screen.tsx"),
  "/activity/:view?": () => import("@/features/activity/screen.tsx"),
  "/inbox": () => import("@/features/activity/inbox-screen.tsx"),
  "/notifications/:id?": () =>
    import("@/features/notifications/notification-screen.tsx"),
  "/config": () => import("@/features/config/screen.tsx"),
  "/settings/connections/:kind?/:machine?/:name?": () =>
    import("@/features/connections/screen.tsx"),
  "/settings/command-line": () => import("@/features/command-line/screen.tsx"),
  "/settings/:view?": () => import("@/web/settings.tsx"),
};

if (process.env.NODE_ENV !== "production") {
  screens["/dev/components"] = () => import("@/web/dev-components.tsx");
}

export const routes = Object.entries(screens).map(([path, load]) => ({
  path,
  Screen: lazy(() => loadPart(load)),
}));

export type Section = {
  href: string;
  label: string;
  icon: LucideIcon;
  /** Without a machine that can do this, the section stays hidden. */
  needs?: Capability;
  /** Pages that belong to this section although their address starts differently. */
  also?: string;
};

const sections: Section[] = [
  { href: "/", label: "Home", icon: HouseIcon, also: "/home/edit" },
  { href: "/apps", label: "Apps", icon: BoxesIcon, also: "/install" },
  { href: "/machines", label: "Machines", icon: ServerIcon },
  {
    href: "/storage",
    label: "Storage",
    icon: HardDriveIcon,
    needs: "storage",
  },
  { href: "/vms", label: "VMs", icon: MonitorIcon, needs: "vms" },
  { href: "/automations", label: "Automations", icon: WorkflowIcon },
  {
    href: "/activity",
    label: "Activity",
    icon: ActivityIcon,
    also: "/notifications",
  },
];

export const settingsSection: Section = {
  href: "/settings",
  label: "Settings",
  icon: SettingsIcon,
};

/** The settings lead there. The search does too. */
export const commandLineSection: Section = {
  href: "/settings/command-line",
  label: "Command line",
  icon: TerminalIcon,
};

/** The header leads there while there is something to apply. At other times the search does. */
export const configSection: Section = {
  href: "/config",
  label: "Config changes",
  icon: GitCompareArrowsIcon,
};

/** The page of the storage leads there. The search does too. */
export const backupsSection: Section = {
  href: "/storage/backups",
  label: "Backups",
  icon: ArchiveIcon,
};

/** What a phone's bottom bar has room for. The rest is under "More". */
export const phoneSections = ["/", "/apps", "/storage", "/activity"];

/** The sections that make sense for these machines. */
export function visibleSections(machines: Machine[] | undefined): Section[] {
  return sections.filter(
    ({ needs }) =>
      !needs ||
      machines?.some(({ capabilities }) => capabilities.includes(needs)),
  );
}

export function isCurrent({ href, also }: Section, path: string): boolean {
  // Preserve existing diagnostic addresses while highlighting the page that owns the check.
  if (path.startsWith("/settings/connections/machine/"))
    return href === "/machines";
  if (path.startsWith("/settings/connections/backups/"))
    return href === "/storage";
  const within = (start: string) =>
    path === start || path.startsWith(`${start}/`);
  if (also !== undefined && within(also)) return true;
  return href === "/" ? path === "/" : within(href);
}
