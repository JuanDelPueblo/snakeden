import type { App, LogLine } from "../../core/types.ts";

const usual = [
  'GET / 200 in 12 ms from "192.0.2.14"',
  "Scheduled job finished in 384 ms",
  "GET /api/status 200 in 3 ms",
  "Checked 1 284 files, 0 changed",
  "Cache hit for user 7",
  "WebSocket client connected from 192.0.2.23",
  "Saved the settings",
  "WARN  Slow query took 1 204 ms: SELECT * FROM items WHERE owner = $1 ORDER BY created_at DESC LIMIT 500",
];
const database = [
  "LOG:  checkpoint starting: time",
  "LOG:  checkpoint complete: wrote 42 buffers (0.3%); write=4.1 s, sync=0.01 s, total=4.2 s",
];
const failing = "ERROR Health check failed: database did not answer in 5 s";

/** The same place in the log always holds the same line, so that tests can rely on it. */
export function logLine(app: App, index: number, at: Date): LogLine {
  const service = app.services[index % app.services.length]!;
  const isDatabase = /database|cache/.test(service.name);
  const fails = app.state === "unhealthy" && !isDatabase && index % 5 === 0;
  const lines = isDatabase ? database : usual;
  const text = fails ? failing : lines[(index * 7) % lines.length]!;
  return {
    at: at.toISOString(),
    service: service.name,
    stream: fails || text.startsWith("LOG:") ? "stderr" : "stdout",
    text,
  };
}
