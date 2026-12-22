import { expect, test } from "bun:test";
import { releaseNotes } from "./notes.ts";

/** In the form of Renovate 45, whose templates this follows. */
const body = `This PR contains the following updates:

| Package | Update | Change |
|---|---|---|
| [jellyfin/jellyfin](https://jellyfin.org) ([source](https://redirect.github.com/jellyfin/jellyfin)) | patch | \`10.11.4\` → \`10.11.5\` |

---

### Release Notes

<details>
<summary>jellyfin/jellyfin (jellyfin/jellyfin)</summary>

### [\`v10.11.5\`](https://redirect.github.com/jellyfin/jellyfin/releases/tag/v10.11.5): 10.11.5

[Compare Source](https://redirect.github.com/jellyfin/jellyfin/compare/v10.11.4...v10.11.5)

#### Changes

* Fix <b>subtitles</b> &amp; seeking [PR [#&#8203;15001](https://redirect.github.com/jellyfin/jellyfin/issues/15001)]
- **Faster** start<br>on slow disks ![chart](https://example.com/chart.png)

---

Thanks to everyone

</details>

---

### Configuration

📅 **Schedule**: (UTC)

- [ ] <!-- rebase-check -->If you want to rebase/retry this PR, check this box
<!--renovate-debug:eyJ9-->
`;

test("the release notes become plain text without what surrounds them", () => {
  const text = `jellyfin/jellyfin (jellyfin/jellyfin)

v10.11.5: 10.11.5

Changes

- Fix subtitles & seeking [PR #15001]
- Faster start
on slow disks

---

Thanks to everyone`;
  expect(releaseNotes(body)).toBe(text);
  expect(releaseNotes(body.replaceAll("\n", "\r\n"))).toBe(text);
});

test("a pull request without release notes has none", () => {
  expect(releaseNotes(null)).toBeUndefined();
  expect(releaseNotes("Only a table\n\n---\n\n### Configuration\n")).toBe(
    undefined,
  );
});

test("a description full of empty lines doesn't hold up the den", () => {
  const start = performance.now();
  releaseNotes(`### Release Notes\n${"\n".repeat(65_000)}Text`);
  expect(performance.now() - start).toBeLessThan(1000);
});
