import { expect, test } from "bun:test";
import {
  cleanReason,
  duration,
  plainText,
  sentenceCase,
  withoutJargon,
} from "./words.ts";

test("alert HTML becomes text with one line per item", () => {
  // From alert/source/volume_status.py
  const html =
    "Pool fast state is DEGRADED.<br>The following devices are not healthy:<ul><li>Disk A is FAULTED</li><li>Disk B is REMOVED</li></ul>";
  expect(plainText(html)).toBe(
    "Pool fast state is DEGRADED.\nThe following devices are not healthy:\n- Disk A is FAULTED\n- Disk B is REMOVED",
  );
});

test("text that only looks like HTML survives, and entities are decoded once", () => {
  expect(plainText("load 3 < 4 &amp;lt;b&gt; &#39;x&#x27;")).toBe(
    "load 3 < 4 &lt;b> 'x'",
  );
  expect(plainText('<a href="javascript:x">Details</a>&#99999999;')).toBe(
    "Details&#99999999;",
  );
});

test("vendor words go, but names that contain them stay", () => {
  expect(withoutJargon("Dataset is locked. Unlock 2 datasets.")).toBe(
    "Folder is locked. Unlock 2 folders.",
  );
  expect(withoutJargon('Task "dataset" uses fast/dataset.')).toBe(
    'Task "dataset" uses fast/dataset.',
  );
});

test("an error keeps its first sentence without the code", () => {
  expect(cleanReason("[EFAULT] Failed to connect\nTraceback …")).toBe(
    "Failed to connect.",
  );
  expect(cleanReason("")).toBe("TrueNAS gave no reason.");
});

test("titles become sentences and abbreviations stay", () => {
  expect(sentenceCase("New SSL Certificate Is Expiring")).toBe(
    "New SSL certificate is expiring",
  );
});

test("durations use the unit that a person would use", () => {
  expect(duration(90_000)).toBe("90 seconds");
  expect(duration(26 * 3_600_000)).toBe("26 hours");
  expect(duration(14.6 * 86_400_000)).toBe("14 days");
});
