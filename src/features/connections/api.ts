import {
  type ListedConnection,
  listConnections,
} from "../../core/connection-list.ts";
import type { Den } from "../../core/den.ts";
import {
  type ConnectionDetails,
  type ConnectionToken,
  Problem,
} from "../../core/drivers.ts";
import { type Api, readBody, textField } from "../../core/http.ts";
import { hideInLog } from "../../core/log.ts";
import type { App, Operation } from "../../core/types.ts";
import type { ConnectionHistory } from "./history.ts";
import type { ConnectionPage } from "./shared.ts";

type Options = {
  history: ConnectionHistory;
  /** The den itself, when it's an app on one of its machines. Its secrets have the tokens. */
  findOwnApp: () => App | undefined;
  /** What the settings of apps do with a secret. */
  secrets: {
    secretNames(appId: string): Promise<string[]>;
    save(
      appId: string,
      wanted: { files: []; secrets: { name: string; value: string }[] },
    ): Promise<Operation>;
  };
};

/** Whatever a service gives out as a token. Nothing with a line break may get into a file of secrets. */
const tokenShape = /^[\x21-\x7e]{16,500}$/;
const notAnApp =
  "SnakeDen isn't an app on one of its machines. Change its tokens where it runs.";

export const connectionsApi =
  ({ history, findOwnApp, secrets }: Options) =>
  ({ state }: Den): Api => {
    /** The tests that run now. Somebody who taps twice waits for the same one. */
    const testing = new Map<string, Promise<number>>();
    let isReplacing = false;

    function find(id: string): ListedConnection {
      const found = listConnections(state.read()).find((one) => one.id === id);
      if (found) return found;
      throw new Problem("This connection doesn't exist anymore.", 404);
    }

    /** The driver that knows this connection. A place for backups belongs to the one of its machine. */
    function detailsOf(one: ListedConnection): ConnectionDetails {
      const own = one.source && state.driver(one.source)?.details;
      if (own) return own;
      const { machineId = "", name, id } = one;
      if (one.kind === "backups") {
        return {
          without: `No new copies of your data in ${name}.`,
          read: async () => ({ facts: factsOf(one), tokens: [] }),
          test: () => testBackups(machineId, id.slice("backups/".length), name),
        };
      }
      return {
        without:
          id === "main-den"
            ? "Changes that only the main den makes have to wait."
            : one.kind === "den"
              ? "Nobody gets to SnakeDen at home while this den is away."
              : "Only the last known state, and no changes from here.",
        read: async () => ({ facts: [], tokens: [] }),
      };
    }

    function factsOf({ id, machineId }: ListedConnection) {
      const target = state
        .read()
        .backups.find((one) => one.machineId === machineId)
        ?.targets.find((one) => `backups/${one.id}` === id);
      const date = (name: string, value: string | undefined) =>
        value ? [{ name, value, isDate: true as const }] : [];
      return [
        ...date("Last good backup", target?.goodAt),
        ...date("Next backup", target?.nextAt),
        ...date("All data checked", target?.checkedAt),
      ];
    }

    /** Lists what is there, which needs the sign-in and the way to it. */
    async function testBackups(
      machineId: string,
      target: string,
      name: string,
    ) {
      const found = state.find("backups", machineId);
      if (!found) throw new Problem("Backups don't go there anymore.", 404);
      const item = found.entry.items.find(({ copies }) =>
        copies.some((copy) => copy.target === name && copy.at),
      );
      if (!item) {
        throw new Problem(`${name} has no backups yet. Back up first.`, 409);
      }
      const { problems } = await found.driver.listBackups(machineId, item.id);
      const problem = problems.find((one) => one.target === target);
      if (problem) throw new Problem(problem.text);
    }

    async function test(one: ListedConnection): Promise<number> {
      const { test } = detailsOf(one);
      if (!test) throw new Problem("This connection can't be tested.", 409);
      const startedAt = performance.now();
      await test();
      return Math.round(performance.now() - startedAt);
    }

    async function read(one: ListedConnection): Promise<ConnectionPage> {
      const details = detailsOf(one);
      const { facts, tokens } = await details.read();
      const known = new Set(tokens.map(({ name }) => name));
      // A machine has tokens of its own, and only it can open them.
      const others = one.tokens
        .filter(({ name }) => !known.has(name))
        .map((token): ConnectionToken => ({
          ...token,
          about: "In the secrets of the machine",
        }));
      const app = details.tryToken && findOwnApp();
      const since = history.since(one.id);
      const refusedAt = history.lastRefusal(one.id);
      return {
        ...(since !== undefined && { since: new Date(since).toISOString() }),
        ...{ without: details.without, facts },
        ...(details.link && { link: details.link }),
        ...(details.settings && { settings: details.settings }),
        ...(!details.test && { isUntestable: true }),
        tokens: [...tokens, ...others],
        ...(app && { tokenApp: app.id }),
        ...(details.tryToken && !app && { tokenNote: notAnApp }),
        ...(refusedAt !== undefined && {
          refusedAt: new Date(refusedAt).toISOString(),
        }),
        day: history.day(one.id),
        events: history.events(one.id),
      };
    }

    return {
      "/api/connections/one": {
        async GET(request) {
          const id = new URL(request.url).searchParams.get("id") ?? "";
          return Response.json(await read(find(id)));
        },
      },

      "/api/connections/test": {
        async POST(request) {
          // Only the name of a connection. The address is always the one from the settings.
          const one = find(textField(await readBody(request), "id"));
          let running = testing.get(one.id);
          if (!running) {
            running = test(one).finally(() => testing.delete(one.id));
            testing.set(one.id, running);
          }
          return Response.json({ tookMs: await running });
        },
      },

      "/api/connections/replace-token": {
        async POST(request) {
          const body = await readBody(request);
          const value = typeof body.value === "string" ? body.value.trim() : "";
          // Before anything can go wrong with it.
          if (tokenShape.test(value)) hideInLog([value]);
          const one = find(textField(body, "id"));
          const name = textField(body, "name");
          if (!tokenShape.test(value)) {
            throw new Problem("This isn't a whole token. Copy it again.", 422);
          }
          const { tryToken } = detailsOf(one);
          if (!tryToken) {
            throw new Problem(`SnakeDen has no token for ${one.name}.`, 409);
          }
          const app = findOwnApp();
          if (!app) throw new Problem(notAnApp, 409);
          if (isReplacing) {
            throw new Problem(
              "Another token is being replaced. Wait for it.",
              409,
            );
          }
          isReplacing = true;
          try {
            await tryToken(name, value);
            // Only now, because nothing can be read from Git after the old token has ended.
            if (!(await secrets.secretNames(app.id)).includes(name)) {
              throw new Problem(
                `The secrets of ${app.name} don't have ${name}, so it comes from somewhere else. Change it there.`,
                409,
              );
            }
            const operation = await secrets.save(app.id, {
              ...{ files: [], secrets: [{ name, value }] },
            });
            return Response.json(operation);
          } finally {
            isReplacing = false;
          }
        },
      },
    };
  };
