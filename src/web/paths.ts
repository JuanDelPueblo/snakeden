import type { Operation } from "@/core/types.ts";

/** Addresses inside the app. Ids look like "home-server/jellyfin". */
const encode = (id: string) => id.split("/").map(encodeURIComponent).join("/");

export const appPath = (id: string) => `/apps/${encode(id)}`;
export const appSettingsPath = (id: string) => `${appPath(id)}/settings`;
export const vmPath = (id: string) => `/vms/${encode(id)}`;
/** One pool on the storage page. */
export const poolPath = (id: string) => `/storage#${encode(id)}`;
export const machinePath = (id: string) => `/machines/${encode(id)}`;

export function targetPath({ kind, id }: Operation["target"]): string {
  switch (kind) {
    case "app":
      return appPath(id);
    case "vm":
      return vmPath(id);
    case "automation":
      return "/automations";
    case "config":
      return "/config";
    case "machine":
      return machinePath(id);
  }
}
