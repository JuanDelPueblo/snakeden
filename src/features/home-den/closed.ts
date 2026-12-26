/** What only the main den does. The home den gets the result from there. */
const paths = [
  ...["/api/machines/invite", "/api/machines/save-key"],
  ...["/api/machines/remove", "/api/machines/expel"],
  ...["/api/machines/update-agent", "/api/profile", "/api/profile/home"],
  ...["/api/install/site", "/api/install/read"],
  ...["/api/install/plan", "/api/install/start"],
  ...["/api/keys/ask", "/api/keys/find", "/api/keys/allow"],
  ...["/api/keys/refuse", "/api/keys/remove", "/api/keys/end"],
  ...["/api/passkeys/begin", "/api/passkeys/add"],
  ...["/api/passkeys/rename", "/api/passkeys/remove"],
  ...["/api/notifications/sources", "/api/notifications/devices"],
  ...["/api/notifications/topics", "/api/notifications/topics/remove"],
  ...["/api/notifications/topics/test"],
  ...["/api/notifications/devices/change", "/api/apps/settings"],
  ...["/api/notifications/devices/remove", "/api/backups/targets"],
  "/api/connections/replace-token",
];

/** Says why the home den doesn't do something. */
export const whyClosedAtHome =
  (mainUrl: string) =>
  (method: string, path: string): string | undefined =>
    method === "POST" && paths.includes(path)
      ? `The home den can't do that. Use the main den at ${mainUrl}.`
      : undefined;
