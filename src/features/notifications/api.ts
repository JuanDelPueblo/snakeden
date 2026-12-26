import { Problem } from "../../core/drivers.ts";
import { type Api, readBody, textField } from "../../core/http.ts";
import { browserName } from "../../core/browser-name.ts";
import type { Notifications } from "./notifications.ts";
import type { NewDevice } from "./shared.ts";

const longestName = 60;

export function notificationsApi({
  inbox,
  push,
  sources,
  topics,
  keys,
}: Notifications): Api {
  function knownSource(id: string): string {
    if (sources.has(id)) return id;
    throw new Problem("This source doesn't exist anymore.", 404);
  }

  return {
    "/api/notifications": {
      GET(request) {
        const query = new URL(request.url).searchParams;
        const before = query.get("before") ?? undefined;
        if (before && !/^\d+-\d+$/.test(before)) throw invalid();
        return Response.json(
          inbox.page({
            before,
            source: query.get("source") ?? undefined,
            unread: query.has("unread"),
            inbox: query.get("inbox") === "1",
          }),
        );
      },
    },
    "/api/notifications/one": {
      GET(request) {
        const id = Number(new URL(request.url).searchParams.get("id"));
        const notification = inbox.show(id);
        if (!notification) {
          throw new Problem("This notification doesn't exist anymore.", 404);
        }
        return Response.json(notification);
      },
    },
    "/api/notifications/read": {
      async POST(request) {
        const { ids } = await readBody(request);
        if (!Array.isArray(ids) || !ids.every(Number.isInteger)) {
          throw invalid();
        }
        inbox.markRead(ids);
        return done();
      },
    },
    "/api/notifications/read-all": {
      async POST(request) {
        const body = await readBody(request);
        const source =
          body.source === undefined ? undefined : textField(body, "source");
        inbox.markAllRead(source);
        return done();
      },
    },
    "/api/notifications/dismiss": {
      async POST(request) {
        const body = await readBody(request);
        const id = body.id;
        if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) {
          throw invalid();
        }
        inbox.dismiss(id);
        return done();
      },
    },
    "/api/notifications/clear": {
      async POST(request) {
        await readBody(request);
        inbox.clear();
        return done();
      },
    },
    "/api/notifications/sources": {
      GET: () => Response.json(sources.list()),
      async POST(request) {
        const body = await readBody(request);
        const id = knownSource(textField(body, "id"));
        sources.setPush(id, switchField(body));
        return Response.json(sources.list());
      },
    },
    "/api/notifications/topics": {
      GET: () => Response.json(topics.read()),
      async POST(request) {
        await topics.add(textField(await readBody(request), "name").trim());
        return Response.json(topics.read());
      },
    },
    "/api/notifications/topics/remove": {
      async POST(request) {
        topics.remove(textField(await readBody(request), "name"));
        return Response.json(topics.read());
      },
    },
    "/api/notifications/topics/test": {
      async POST(request) {
        const name = textField(await readBody(request), "name");
        return Response.json({ isSent: await topics.sendTest(name) });
      },
    },
    "/api/notifications/key": {
      GET: () => Response.json({ key: keys.publicKey }),
    },
    "/api/notifications/devices": {
      GET: () => Response.json(push.devices()),
      async POST(request) {
        const body = (await readBody(request)) as Partial<NewDevice>;
        const { endpoint, keys: secrets } = Object(body.subscription);
        const { p256dh, auth } = Object(secrets);
        if (typeof endpoint !== "string") throw invalid();
        return Response.json(
          await push.register(
            { endpoint, keys: { p256dh, auth } },
            body.name === undefined
              ? browserName(request.headers.get("user-agent") ?? "")
              : nameField(body),
            body.replaces && textField(body, "replaces"),
            body.isRenewal === true,
          ),
        );
      },
    },
    "/api/notifications/devices/change": {
      async POST(request) {
        const body = await readBody(request);
        return Response.json(
          push.change(textField(body, "id"), {
            name: body.name === undefined ? undefined : nameField(body),
            push: body.push === undefined ? undefined : switchField(body),
          }),
        );
      },
    },
    "/api/notifications/devices/remove": {
      async POST(request) {
        push.remove(textField(await readBody(request), "id"));
        return done();
      },
    },
    "/api/notifications/devices/test": {
      async POST(request) {
        await push.test(textField(await readBody(request), "id"));
        return done();
      },
    },
  };
}

const done = () => new Response(null, { status: 204 });
const invalid = () =>
  new Problem("The request isn't valid. Reload the page.", 400);

function switchField({ push }: Record<string, unknown>): boolean {
  if (typeof push !== "boolean") throw invalid();
  return push;
}

function nameField(body: Record<string, unknown>): string {
  const name = String(body.name).trim();
  if (name === "") throw new Problem("Give the device a name.", 400);
  if (name.length > longestName) {
    throw new Problem(
      `This name is too long. Use at most ${longestName} characters.`,
      400,
    );
  }
  return name;
}
