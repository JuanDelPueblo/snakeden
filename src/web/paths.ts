/** Addresses inside the app. Ids look like "home-server/jellyfin". */
const encode = (id: string) => id.split("/").map(encodeURIComponent).join("/");

export const appPath = (id: string) => `/apps/${encode(id)}`;
export const vmPath = (id: string) => `/vms/${encode(id)}`;
/** One pool on the storage page. */
export const poolPath = (id: string) => `/storage#${encode(id)}`;
export const machinePath = (id: string) => `/machines/${encode(id)}`;
