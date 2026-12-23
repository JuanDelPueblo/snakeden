import { contentId } from "../../core/content-id.ts";
import {
  changedInGit,
  Problem,
  type Report,
  type UpdatesDriver,
} from "../../core/drivers.ts";
import { fileOf } from "./files.ts";
import { sampleConfig } from "./installs.ts";
import { purpose } from "../github/connection.ts";
import { githubSample, sampleTokens } from "./connections.ts";
import type { Homelab } from "./homelab.ts";
import type { Wait } from "./index.ts";

const isOfMachine = (file: string) =>
  /:[^/]+\/(machine\.toml|secrets\.env)$/.test(file);

/** The proposals of the pretend homelab. Accepting one takes a moment and always works. */
export function updatesDriver(homelab: Homelab, wait: Wait): UpdatesDriver {
  let report: Report = () => {};
  const reportUpdates = () =>
    report({ updates: homelab.proposals.map(({ update }) => update) });
  const find = (id: string) =>
    homelab.proposals.find(({ update }) => update.id === id);

  const all = () => [...homelab.files.values()];
  function readFile(file: string) {
    const text = all()
      .find((files) => files.has(file))
      ?.get(file);
    if (text === undefined) return { file, version: "", text: "" };
    return { file, version: contentId(text), text };
  }
  /** A new file belongs to the app whose folder it is in. */
  const write = (file: string, text: string) =>
    (
      all().find((files) => files.has(file)) ??
      all().find((files) =>
        [...files.keys()].some((one) =>
          file.startsWith(one.slice(0, one.lastIndexOf("/") + 1)),
        ),
      )
    )?.set(file, text);
  let tries = 0;

  return {
    id: "github",
    name: "GitHub",
    purpose,
    details: githubSample(wait),

    async run(send, signal) {
      report = send;
      await wait(700);
      report({ connection: { state: "connected", tokens: sampleTokens() } });
      reportUpdates();
      await new Promise((resolve) =>
        signal.addEventListener("abort", resolve, { once: true }),
      );
    },

    async acceptUpdate({ id, commit }, progress) {
      const proposal = find(id);
      if (proposal?.update.commit !== commit) {
        throw new Problem(
          "This version has changed since you looked at it. Look at it and update again.",
          409,
        );
      }
      if (proposal.update.accepted) return;
      progress.step("Checking the new version");
      await wait(800);
      progress.step("Accepting the new version");
      await wait(800);
      const app = homelab.apps.find(({ id: appId }) =>
        proposal.update.files.includes(fileOf(appId)),
      );
      const [file] = proposal.update.files;
      proposal.before = new Map([[file!, readFile(file!).text]]);
      for (const { name, image } of app?.services ?? []) {
        const next = proposal.update.images[name];
        if (next) write(file!, readFile(file!).text.replaceAll(image, next));
      }
      proposal.update = { ...proposal.update, accepted: true };
      const name = app?.id.split("/")[1] ?? "an app";
      report({
        events: [{ kind: "saved", text: `Accepted a new version of ${name}` }],
      });
      reportUpdates();
    },

    updateArrived(id) {
      homelab.proposals = homelab.proposals.filter(
        ({ update }) => update.id !== id,
      );
      reportUpdates();
    },

    async takeBackUpdate(id) {
      const proposal = find(id);
      if (!proposal) return;
      await wait(500);
      for (const [file, text] of proposal.before ?? []) write(file, text);
      const { accepted: _, ...update } = proposal.update;
      proposal.update = { ...update, failedBefore: true };
      reportUpdates();
    },

    updateNotes: (id) => find(id)?.notes,

    ...sampleConfig(homelab, wait),

    async readFiles(files) {
      await wait(300);
      return files.map((file) => {
        if (!isOfMachine(file)) return readFile(file);
        const isSettings = file.endsWith("/machine.toml");
        const now =
          homelab.machineFiles.get(file) ??
          (isSettings ? 'pools = ["fast", "tank"]\n' : "");
        return { file, version: contentId(now), text: now };
      });
    },

    async changeFiles(files) {
      await wait(500);
      let text = "";
      for (const { file, change } of files) {
        const [now] = isOfMachine(file) ? await this.readFiles([file]) : [];
        const next = change(now?.text ?? "");
        if (isOfMachine(file)) homelab.machineFiles.set(file, next ?? "");
        text += next ?? "";
      }
      for (const machine of homelab.machines) {
        const { publicKey } = machine.missingKey ?? {};
        if (publicKey && text.includes(publicKey)) delete machine.missingKey;
      }
    },

    async saveSettings({ files, images, message, replaces }, progress) {
      progress.step("Saving the new settings");
      await wait(1200);
      if (files.some(({ file }) => file.includes("/forgejo/"))) {
        tries += 1;
        // Somebody else is faster now and then, so that this can be tried too.
        if (tries % 2 === 1) {
          const { file, text } = readFile(files[0]!.file);
          write(file, `${text}# Looked at ${tries} times\n`);
        }
      }
      if (files.some(({ file, seen }) => readFile(file).version !== seen)) {
        throw changedInGit();
      }
      for (const { file, text } of files) write(file, text);
      report({ events: [{ kind: "saved", text: `Saved "${message}"` }] });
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
  };
}
