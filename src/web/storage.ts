/**
 * What this browser remembers for the app. It can be out of space or keep nothing at all, and the app
 * has to work without it.
 */
export function recall(key: string): string | undefined {
  try {
    return localStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

/** The machines that somebody has removed here, with what is left to do for each. */
export const removedMachinesKey = "removed-machines";

/** Without a value, it forgets the key. */
export function remember(key: string, value?: string) {
  try {
    if (value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Then it lasts until the page closes.
  }
}
