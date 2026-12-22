/**
 * The push services of the browsers. The den sends requests to an address that a browser names, so
 * without this list anyone who is logged in could point it at a machine in the home network. ntfy
 * uses the same list. Chrome, Edge on Android, Brave, Opera and Samsung Internet use Google's.
 */
const hosts = [
  "fcm.googleapis.com",
  // Chrome's test versions
  "jmt17.google.com",
  "updates.push.services.mozilla.com",
  "web.push.apple.com",
];
/** Edge on Windows gets a different host name in every region, such as wns2-par02p. */
const windowsHost = /^[a-z0-9-]+\.notify\.windows\.com$/;

export function isPushService(endpoint: string): boolean {
  if (endpoint.length > 2000 || !URL.canParse(endpoint)) return false;
  const { protocol, hostname, port, username, password } = new URL(endpoint);
  return (
    protocol === "https:" &&
    port === "" &&
    username === "" &&
    password === "" &&
    (hosts.includes(hostname) || windowsHost.test(hostname))
  );
}
