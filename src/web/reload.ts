const reloadedKey = "reloaded-for-part";
let isReloading = false;

/** Reloads the page because a file of it is missing. Answers false when that wouldn't help. */
export async function reloadOnce(): Promise<boolean> {
  if (!(await isReachable())) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // A reload would replace the page by the browser's own error.
    if (!(await isReachable())) return false;
  }
  // Several files can be missing at the same time.
  if (isReloading) return true;
  // If the last reload didn't help, another one won't either.
  const last = Number(sessionStorage.getItem(reloadedKey));
  if (Math.abs(Date.now() - last) < 10_000) return false;
  sessionStorage.setItem(reloadedKey, String(Date.now()));
  isReloading = true;
  location.reload();
  return true;
}

async function isReachable(): Promise<boolean> {
  try {
    return (await fetch("/", { cache: "no-store" })).ok;
  } catch {
    return false;
  }
}
