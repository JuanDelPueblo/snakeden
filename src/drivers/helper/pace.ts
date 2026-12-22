const second = 1000;
const minute = 60 * second;

/** Only tests change these. */
export type Pace = typeof realPace;

export const realPace = {
  /** How long an unknown connection may take for its first message. */
  greetingMs: 10 * second,
  /** A helper says something every 20 seconds, so a line that is silent for longer is dead. */
  silentMs: 60 * second,
  /** Reports that come faster than this wait, and only the last one counts. */
  reportEveryMs: 3 * second,
  /** A line that comes back within this time wasn't an outage. */
  graceMs: 20 * second,
  /** How long a machine may take for its first report. */
  firstMs: 90 * second,
  /** Two machines with one key count as one again after this long without the other. */
  copiedMs: 10 * minute,
  /** How often to look whether something has happened. */
  lookMs: second,
  /** How long a machine may take to restart. */
  backMs: 15 * minute,
  /** How long its apps may take after that. */
  appsMs: 10 * minute,
  /** What is known about apps can be this old, although it has just arrived. */
  staleMs: minute,
  /** A request that a later report doesn't have after this long never arrived. */
  answerMs: 2 * minute,
  /** How long a change may wait for a lost line. */
  awayMs: 30 * minute,
  /** How long a change may take at most. */
  changeMs: 6 * 60 * minute,
  /** A browser waits for these, and its connection ends after two minutes. */
  quickMs: 100 * second,
  leaveMs: minute,
  /** How often to compare the versions of Komodo on the machines. */
  versionsMs: 5 * minute,
  /** How long one of these may take, and how long it may wait for a lost line. */
  updateMs: 30 * minute,
  updateAwayMs: 5 * minute,
  /** How long to wait after an update of it that failed. Each further one doubles that, up to a day. */
  retryMs: 60 * minute,
  longestMs: 24 * 60 * minute,
};
