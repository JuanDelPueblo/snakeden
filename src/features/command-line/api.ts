import type { Den } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import { type Api, readBody, textField } from "../../core/http.ts";
import { keyRights } from "../../core/key-text.ts";
import { keyIn, type Keys } from "../../core/keys.ts";
import { clientOf } from "../../core/login-limit.ts";
import type { CommandLine } from "./shared.ts";

/** Who may use the den from the command line of another computer. */
export function commandLineApi(keys: Keys, { origin }: URL): (den: Den) => Api {
  const code = async (request: Request) =>
    textField(await readBody(request), "code");

  return () => ({
    "/api/keys": {
      GET: () =>
        Response.json({
          keys: keys.list(),
          install: `curl -fsSL ${origin}/command/install.sh | sh`,
          logIn: `snakeden login ${origin}`,
        } satisfies CommandLine),
    },
    "/api/keys/find": {
      POST: async (request) => Response.json(keys.find(await code(request))),
    },
    "/api/keys/allow": {
      async POST(request) {
        const body = await readBody(request);
        const rights = keyRights.find((one) => one === body.rights);
        if (!rights) {
          throw new Problem("The request isn't valid. Reload the page.", 400);
        }
        return Response.json(keys.allow(textField(body, "code"), rights));
      },
    },
    "/api/keys/refuse": {
      async POST(request) {
        keys.refuse(await code(request));
        return new Response(null, { status: 204 });
      },
    },
    "/api/keys/remove": {
      async POST(request) {
        keys.remove(textField(await readBody(request), "id"));
        return new Response(null, { status: 204 });
      },
    },

    // The rest is for the computer itself.
    "/api/keys/ask": {
      async POST(request, server) {
        const { name } = await readBody(request);
        const client = clientOf(
          server.requestIP(request)?.address,
          request.headers.get("x-forwarded-for"),
        );
        return Response.json(keys.ask({ name, key: keyIn(request) }, client));
      },
    },
    "/api/keys/own": {
      GET: (request) => Response.json(keys.answer(request)),
    },
    /** A computer that logs out takes its own key along, and no other one. */
    "/api/keys/end": {
      POST(request) {
        const key = keys.read(request);
        if (key) keys.remove(key.id);
        return new Response(null, { status: 204 });
      },
    },
  });
}
