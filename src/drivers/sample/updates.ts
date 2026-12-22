import { contentId } from "../../core/content-id.ts";
import {
  changedInGit,
  type GitChange,
  Problem,
  type Report,
  type UpdatesDriver,
} from "../../core/drivers.ts";
import { fileOf } from "./files.ts";
import type { Homelab, Proposal } from "./homelab.ts";
import type { Wait } from "./index.ts";

/** The proposals and the files of the pretend homelab. Accepting a version takes a moment and always works. */
export function updatesDriver(homelab: Homelab, wait: Wait): UpdatesDriver {
  let report: Report = () => {};
  const { git, commits } = homelab;
  const reportUpdates = () => {
    homelab.reported = homelab.proposals;
    report({ updates: homelab.proposals.map(({ update }) => update) });
    // In the same moment, or "Update app" would be there before anyone can say to which version.
    homelab.proposalsChanged();
  };
  const find = (id: string) =>
    homelab.proposals.find(({ update }) => update.id === id);

  function readFile(file: string) {
    const text = git.get(file);
    return text === undefined
      ? undefined
      : { file, version: contentId(text), text };
  }
  /** Changes files in one commit. Resolves to its id. */
  function write(changes: Pick<GitChange, "file" | "text">[]): string {
    for (const { file, text } of changes) {
      if (text === undefined) git.delete(file);
      else git.set(file, text);
    }
    const commit = contentId(Bun.randomUUIDv7());
    commits.push(commit);
    return commit;
  }
  let tries = 0;
  /** The machines on which a commit for an app named "offline" has failed already. The next one works. */
  const failed = new Set<string>();

  /**
   * The bot proposes a version again when Git has gone back from it, and takes back what it proposed for
   * an app that isn't there anymore.
   */
  function lookAgain() {
    const isWithout = ({ update }: Proposal) =>
      update.files.every((file) => git.has(file)) &&
      !update.files.some((file) =>
        Object.values(update.images).some((image) =>
          git.get(file)!.includes(image),
        ),
      );
    const again = homelab.arrived.filter(isWithout);
    homelab.arrived = homelab.arrived.filter((one) => !again.includes(one));
    homelab.proposals = homelab.proposals.filter(({ update }) =>
      update.files.every((file) => git.has(file)),
    );
    for (const { update, notes } of again) {
      const number = 45 + commits.length;
      const { accepted: _, ...rest } = update;
      homelab.proposals.push({
        notes,
        update: {
          ...rest,
          id: `example/homelab#${number}`,
          commit: contentId(`${number}`),
          url: `https://github.com/example/homelab/pull/${number}`,
        },
      });
    }
    reportUpdates();
  }

  return {
    id: "sample-updates",
    name: "Updates",

    async run(send, signal) {
      report = send;
      await wait(700);
      report({ connection: { state: "connected" } });
      reportUpdates();
      await new Promise((resolve) =>
        signal.addEventListener("abort", resolve, { once: true }),
      );
    },

    async acceptUpdate({ id, commit }, progress) {
      const proposal = find(id);
      if (proposal?.update.commit !== commit) {
        throw new Problem("This version isn't proposed anymore.", 409);
      }
      if (proposal.update.accepted) return;
      progress.step("Checking the new version");
      await wait(800);
      progress.step("Accepting the new version");
      await wait(800);
      const { files, images } = proposal.update;
      const app = homelab.apps.find(({ id: appId }) =>
        files.includes(fileOf(appId)),
      );
      write(
        files.map((file) => {
          let text = git.get(file) ?? "";
          for (const { name, image } of app?.services ?? []) {
            text = text.replaceAll(image, images[name] ?? image);
          }
          return { file, text };
        }),
      );
      proposal.update = { ...proposal.update, accepted: true };
      reportUpdates();
    },

    updateArrived(id) {
      const proposal = find(id);
      if (proposal && !proposal.update.settings) {
        homelab.arrived.push(proposal);
      }
      homelab.proposals = homelab.proposals.filter((one) => one !== proposal);
      reportUpdates();
    },

    updateNotes: (id) => find(id)?.notes,

    async readFiles(files) {
      await wait(300);
      return files.map(
        (file) => readFile(file) ?? { file, version: "", text: "" },
      );
    },

    async saveSettings({ files, images, replaces }, progress) {
      progress.step("Saving the new settings");
      await wait(1200);
      if (files.some(({ file }) => file.includes("/forgejo/"))) {
        tries += 1;
        // Somebody else is faster now and then, so that this can be tried too.
        if (tries % 2 === 1) {
          const { file } = files[0]!;
          write([
            { file, text: `${git.get(file)}# Looked at ${tries} times\n` },
          ]);
        }
      }
      if (files.some(({ file, seen }) => readFile(file)?.version !== seen)) {
        throw changedInGit();
      }
      write(files);
      const id = `example/homelab#settings-${Bun.randomUUIDv7()}`;
      const { file } = files[0]!;
      homelab.proposals.push({
        update: {
          id,
          commit: id,
          url: `https://github.com/example/homelab/commits/main/${file.split(":")[1]}`,
          changes: [],
          major: false,
          hasNotes: false,
          accepted: true,
          settings: true,
          files: files.map((one) => one.file),
          images,
          contents: Object.fromEntries(
            files.map((one) => [one.file, contentId(one.text)]),
          ),
          replaces,
        },
      });
      reportUpdates();
      return id;
    },

    findSettings: async () => "exact",
    checkSettings: async () => {},

    async readFile(file) {
      await wait(200);
      return readFile(file);
    },

    async commit(changes) {
      await wait(1200);
      const machine = changes
        .map(({ file }) => /:([^/]+)\/offline\//.exec(file)?.[1])
        .find((one) => one !== undefined);
      if (machine && !failed.has(machine)) {
        failed.add(machine);
        throw new Problem("GitHub doesn't answer. Try again in a few minutes.");
      }
      const missing = changes.filter(
        ({ file, text }) => git.get(file) !== text,
      );
      if (missing.length === 0) return commits.at(-1)!;
      if (changes.some(({ file, seen }) => readFile(file)?.version !== seen)) {
        throw new Problem(
          "The files in Git have changed since you looked. Look at them and try again.",
          409,
        );
      }
      const commit = write(missing);
      lookAgain();
      return commit;
    },

    async hasCommit(own, commit) {
      const place = (id: string) =>
        commits.findIndex((one) => one.startsWith(id));
      return place(own) >= 0 && place(commit) >= place(own);
    },

    async withdraw(files, images) {
      const isMeant = ({ update }: Proposal) =>
        update.accepted === true &&
        update.files.some((file) => files.includes(file)) &&
        Object.entries(images).some(
          ([service, image]) => update.images[service] === image,
        );
      const meant = homelab.proposals.filter(isMeant);
      homelab.arrived.push(...meant);
      homelab.proposals = homelab.proposals.filter(
        (one) => !meant.includes(one),
      );
      lookAgain();
    },
  };
}
