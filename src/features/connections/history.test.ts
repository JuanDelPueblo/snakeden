import { expect, test } from "bun:test";
import { hideInLog } from "../../core/log.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import type { Connection, DenState } from "../../core/types.ts";
import { ConnectionHistory } from "./history.ts";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const start = Date.parse("2026-03-10T12:00:00Z");

const stateWith = (state: Connection["state"], problem?: string) =>
  ({
    connections: [{ id: "ntfy", name: "ntfy", purpose: "", state, problem }],
  }) as unknown as DenState;
const good = stateWith("connected");
const bad = (problem = "ntfy doesn't answer.") => stateWith("failed", problem);

function begin(database = openTestDatabase()) {
  const history = new ConnectionHistory(database);
  /** Looks as the den does, once a minute. */
  const pass = (state: DenState, from: number, to: number) => {
    for (let at = from; at <= to; at += minute) history.look(state, at);
  };
  return { database, history, pass };
}

test("a quiet day is one row, and every hour of it worked", () => {
  const { database, history, pass } = begin();
  pass(good, start - day, start);
  expect(history.day("ntfy", start)).toEqual({
    hours: Array.from({ length: 24 }, () => "worked" as const),
    ...{ failedMs: 0, unknownMs: 0 },
  });
  expect(history.since("ntfy")).toBe(start - day);
  expect(history.events("ntfy", start)).toEqual([]);
  const rows = database.query("SELECT * FROM connection_states").all();
  expect(rows).toHaveLength(1);
});

test("an outage colours its hours and is an event with its length", () => {
  const { history, pass } = begin();
  pass(good, start - day, start - 3 * hour);
  const from = start - 3 * hour + minute;
  pass(bad(), from, from + 89 * minute);
  // A driver that tries again doesn't end the outage.
  pass(stateWith("connecting"), from + 90 * minute, from + 95 * minute);
  pass(good, from + 96 * minute, start);
  const { hours, failedMs } = history.day("ntfy", start);
  expect(hours.slice(-4)).toEqual(["worked", "failed", "failed", "worked"]);
  expect(failedMs).toBe(96 * minute);
  expect(history.events("ntfy", start)).toEqual([
    {
      ...{ at: new Date(from).toISOString(), isProblem: true },
      ...{ text: "ntfy doesn't answer", lastedMs: 96 * minute },
    },
  ]);
  expect(history.since("ntfy")).toBe(from + 96 * minute);
});

test("nobody knows what happened while the den was off, and the same state goes on", () => {
  const { database, history: first, pass } = begin();
  pass(good, start - 30 * hour, start - 10 * hour);
  const second = begin(database);
  second.pass(good, start - 5 * hour, start);
  const { hours, unknownMs } = second.history.day("ntfy", start);
  expect(hours.filter((one) => one === "unknown")).toHaveLength(5);
  expect(unknownMs).toBe(5 * hour);
  expect(second.history.since("ntfy")).toBe(start - 30 * hour);
  expect(second.history.events("ntfy", start)).toMatchObject([
    { text: "SnakeDen was off", lastedMs: 5 * hour },
  ]);
  expect(first.since("ntfy")).toBe(start - 30 * hour);
});

test("an outage that goes on over a restart is one event without an end", () => {
  const { database, pass } = begin();
  pass(good, start - 5 * hour, start - 4 * hour);
  pass(bad(), start - 4 * hour + minute, start - 3 * hour);
  const { history, pass: goOn } = begin(database);
  goOn(bad(), start - 2 * hour, start);
  expect(history.events("ntfy", start)).toEqual([
    {
      ...{ text: "SnakeDen was off", lastedMs: hour },
      at: new Date(start - 3 * hour).toISOString(),
    },
    {
      ...{ text: "ntfy doesn't answer", isProblem: true },
      at: new Date(start - 4 * hour + minute).toISOString(),
    },
  ]);
});

test("before the first look and for an unknown connection, nothing is claimed", () => {
  const { history } = begin();
  history.look(good, start);
  const { hours, unknownMs } = history.day("ntfy", start + minute);
  expect(hours.slice(0, 23)).not.toContain("worked");
  expect(unknownMs).toBe(day - minute);
  expect(history.day("elsewhere", start).hours).not.toContain("failed");
  expect(history.events("elsewhere", start)).toEqual([]);
  expect(history.since("elsewhere")).toBeUndefined();
});

test("old rows go, and what still holds stays", () => {
  const { database, history } = begin();
  history.look(good, start - 10 * day);
  history.happened("ntfy", [{ text: "Old" }], start - 10 * day);
  // Nothing changes for a long time.
  for (let at = start - 10 * day; at <= start; at += 2 * minute) {
    history.look(good, at);
  }
  expect(history.since("ntfy")).toBe(start - 10 * day);
  expect(history.day("ntfy", start).hours).not.toContain("unknown");
  expect(
    database.query("SELECT count(*) AS n FROM connection_events").get(),
  ).toEqual({ n: 0 });

  // A connection that comes and goes doesn't fill the disk either.
  for (let i = 0; i < 200; i++) {
    history.happened("ntfy", [{ text: `Message ${i}` }], start);
  }
  expect(
    database.query("SELECT count(*) AS n FROM connection_events").get(),
  ).toEqual({ n: 50 });
  expect(history.events("ntfy", start)).toHaveLength(12);
});

test("a number that goes up in the words doesn't make another outage", () => {
  const { database, history } = begin();
  for (let ago = 1; ago < 6; ago++) {
    history.look(bad(`Last here ${ago} days ago.`), start + ago * minute);
  }
  const rows = database.query("SELECT * FROM connection_states").all();
  expect(rows).toHaveLength(1);
  expect(history.events("ntfy", start + hour)).toHaveLength(1);
});

test("a refusal counts until something was saved", () => {
  const { history } = begin();
  history.happened("github", [{ text: "No", kind: "refused" }], start);
  history.happened("github", [{ text: "Found something" }], start + 1);
  expect(history.lastRefusal("github")).toBe(start);
  history.happened("github", [{ text: "Saved", kind: "saved" }], start + 2);
  expect(history.lastRefusal("github")).toBeUndefined();
});

test("a secret in the words of a service isn't written down", () => {
  const { database, history } = begin();
  const token = "github_pat_that_must_not_show_up";
  hideInLog([token]);
  history.look(bad(`Refused ${token}`), start);
  history.happened("ntfy", [{ text: `Token ${token}\nended` }], start);
  const all = ["connection_states", "connection_events"].map((table) =>
    database.query(`SELECT * FROM ${table}`).all(),
  );
  expect(JSON.stringify(all)).not.toContain(token);
  expect(JSON.stringify(all)).toContain("Token [hidden] ended");
});

test("a clock that was set back starts anew, and nothing breaks", () => {
  const { history, pass } = begin();
  pass(good, start, start + 2 * hour);
  pass(bad(), start + hour, start + 90 * minute);
  const { hours } = history.day("ntfy", start + 90 * minute);
  expect(hours).toHaveLength(24);
  expect(hours.at(-1)).toBe("failed");
  expect(history.since("ntfy")).toBe(start + hour);
});

test("a computer that slept, or whose clock was wrong, leaves a gap", () => {
  const { history, pass } = begin();
  // The clock of a computer without a battery begins in 1970.
  history.look(good, 5 * minute);
  expect(history.since("ntfy")).toBeUndefined();
  pass(good, start - 20 * hour, start - 12 * hour);
  // The same den goes on.
  pass(good, start - 2 * hour, start);
  expect(history.day("ntfy", start).unknownMs).toBe(14 * hour);
  expect(history.since("ntfy")).toBe(start - 20 * hour);
  expect(history.events("ntfy", start)).toMatchObject([
    { text: "SnakeDen was off", lastedMs: 10 * hour },
  ]);
  // A look that comes late, because the computer is busy, isn't one.
  history.look(good, start + 2 * minute);
  expect(history.day("ntfy", start + 2 * minute).unknownMs) //
    .toBe(14 * hour - 2 * minute);
});
