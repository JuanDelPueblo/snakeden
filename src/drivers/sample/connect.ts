import type { Database } from "bun:sqlite";
import type { TopicEvent } from "../../core/drivers.ts";
import type { SampleKind } from "../../core/settings.ts";
import { writeConnections } from "./connections.ts";
import { writeDevices, writeHistory, writeName } from "./history.ts";
import { sampleHomelab } from "./index.ts";

/** The pretend homelab for a den, with a past in its database. */
export function connectSample(
  kind: SampleKind,
  database: Database,
  receive: (event: TopicEvent) => void,
): ReturnType<typeof sampleHomelab> {
  if (kind !== "empty") {
    writeHistory(database, kind);
    writeDevices(database);
    writeName(database);
    writeConnections(database, kind);
  }
  return sampleHomelab(kind, 1, receive);
}
