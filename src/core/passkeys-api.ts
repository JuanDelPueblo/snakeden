import type { Server } from "bun";
import { Problem } from "./drivers.ts";
import { type Api, readBody, textField, withCookies } from "./http.ts";
import type { Passkeys } from "./passkeys.ts";
import type { Sessions } from "./session.ts";

/**
 * Lets a client try something that proves who it is. `work` throws a `Problem` when that was wrong. After
 * too many of those the answer is a refusal, and `work` doesn't run.
 */
export type Attempt = (
  request: Request,
  server: Server<undefined>,
  work: () => void,
) => Response | undefined;

/** With a certificate next to it, a new passkey is still far shorter. */
const longestAnswer = 16_000;

/** The login without the password, and the list of what opens it. */
export const passkeysApi = (
  passkeys: Passkeys,
  sessions: Sessions,
  attempt: Attempt,
): Api => ({
  "/api/login/passkey/begin": {
    POST: () => Response.json({ request: passkeys.beginLogin() }),
  },
  "/api/login/passkey": {
    async POST(request, server) {
      const body = await readBody(request);
      const answer = {
        id: bytesField(body, "id").toString("base64url"),
        clientData: bytesField(body, "clientData"),
        authenticatorData: bytesField(body, "authenticatorData"),
        signature: bytesField(body, "signature"),
      };
      const refused = attempt(request, server, () => passkeys.logIn(answer));
      if (refused) return refused;
      return withCookies(
        Response.json({ loggedIn: true }),
        sessions.create(Date.now(), answer.id),
      );
    },
  },

  // The rest needs a session.
  "/api/passkeys": {
    GET: (request) =>
      Response.json({
        passkeys: passkeys.list(sessions.read(request)?.passkey),
      }),
  },
  /**
   * Whoever finds an open browser could otherwise leave a key of their own behind, which would work after a
   * new password too.
   */
  "/api/passkeys/begin": {
    async POST(request, server) {
      const body = await readBody(request);
      const [password, name] = [
        textField(body, "password"),
        textField(body, "name"),
      ];
      const refused = attempt(request, server, () => {
        if (sessions.passwordIsRight(password)) return;
        // Not 401, because the session is fine.
        throw new Problem("That password isn't right. Try again.", 403);
      });
      return refused ?? Response.json(passkeys.beginAdd(name));
    },
  },
  "/api/passkeys/add": {
    async POST(request) {
      const body = await readBody(request);
      const answer = {
        clientData: bytesField(body, "clientData"),
        attestation: bytesField(body, "attestation"),
      };
      return Response.json(passkeys.add(textField(body, "name"), answer));
    },
  },
  "/api/passkeys/rename": {
    async POST(request) {
      const body = await readBody(request);
      passkeys.rename(textField(body, "id"), textField(body, "name"));
      return new Response(null, { status: 204 });
    },
  },
  /** Whoever has logged in with it is logged out, also the browser that asks for this. */
  "/api/passkeys/remove": {
    async POST(request) {
      passkeys.remove(textField(await readBody(request), "id"));
      return new Response(null, { status: 204 });
    },
  },
});

/** Bytes travel as base64url. */
function bytesField(body: Record<string, unknown>, name: string): Buffer {
  const value = body[name];
  const isRight =
    typeof value === "string" &&
    value.length <= longestAnswer &&
    /^[\w-]+$/.test(value);
  if (isRight) return Buffer.from(value, "base64url");
  throw new Problem(
    `The request has no valid "${name}". Reload the page.`,
    400,
  );
}
