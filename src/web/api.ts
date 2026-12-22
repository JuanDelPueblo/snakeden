import { useState } from "react";
import { Problem } from "@/core/drivers.ts";
import type { Operation } from "@/core/types.ts";
import { toast } from "@/web/components/ui/toast.tsx";
import { endSession } from "@/web/live.ts";
import { followOperation } from "@/web/operations.ts";

/**
 * Asks the den to do something. Throws a `Problem` with a sentence for people when that fails. When
 * the reply is an operation, a toast tells how it ended, whatever screen the person is on by then.
 */
export async function send<T = unknown>(
  path: string,
  body: unknown = {},
): Promise<T> {
  const reply = await ask<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (isOperation(reply)) followOperation(reply.id);
  return reply;
}

/** Reads something that isn't part of the live state. Fails in the same way as `send`. */
export function load<T>(path: string, signal?: AbortSignal): Promise<T> {
  return ask<T>(path, { signal });
}

async function ask<T>(path: string, options: RequestInit): Promise<T> {
  const response = await fetch(path, options).catch(() => {
    options.signal?.throwIfAborted();
    throw new Problem(
      "Couldn't reach the server. Check your connection and try again.",
      0,
    );
  });
  const reply = await response.json().catch(() => undefined);

  // The login answers with the same status when the password is wrong.
  if (response.status === 401 && path !== "/api/login") {
    endSession();
    throw new Problem("Your login has ended. Log in again.", 401);
  }
  if (!response.ok) {
    throw new Problem(
      reply?.problem ?? "The server had a problem. Try again in a moment.",
      response.status,
    );
  }
  return reply as T;
}

/**
 * A `send` for a button: `pending` while the den hasn't answered, and a toast when it refuses.
 * `run` never throws. It returns undefined when the request failed.
 */
export function useAction<T = unknown>(path: string) {
  const [pending, setPending] = useState(false);

  async function run(body?: unknown): Promise<T | undefined> {
    setPending(true);
    try {
      return await send<T>(path, body);
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      // The login screen already says why.
      if (error.status !== 401) {
        toast.add({ type: "error", title: error.message });
      }
      return undefined;
    } finally {
      setPending(false);
    }
  }

  return { run, pending };
}

function isOperation(reply: unknown): reply is Operation {
  return (
    typeof reply === "object" &&
    reply !== null &&
    "id" in reply &&
    "steps" in reply
  );
}
