import { Problem } from "@/core/drivers.ts";
import type { NewPasskeyRequest, PasskeyRequest } from "@/core/passkeys.ts";
import { send } from "@/web/api.ts";

/** Browsers have this only with an encrypted connection. */
export const hasPasskeys = () => typeof PublicKeyCredential !== "undefined";

/** How long the browser may ask. The challenge of the den lasts longer. */
const patienceMs = 5 * 60 * 1000;

/**
 * Makes a passkey on this device and tells the den. Throws a `Problem` when that didn't work. After `signal`
 * the den doesn't hear of it anymore, whatever the device still does.
 */
export async function addPasskey(
  name: string,
  password: string,
  signal: AbortSignal,
): Promise<void> {
  const request = await send<NewPasskeyRequest>("/api/passkeys/begin", {
    ...{ password, name },
  });
  signal.throwIfAborted();
  const credential = await navigator.credentials
    .create({
      signal,
      publicKey: {
        challenge: toBytes(request.challenge),
        rp: { id: request.rpId, name: "SnakeDen" },
        // There is one login for everybody. A second passkey on a device takes the place of the first.
        user: {
          id: new TextEncoder().encode("snakeden"),
          name: "snakeden",
          displayName: "SnakeDen",
        },
        pubKeyCredParams: request.algorithms.map((alg) => ({
          type: "public-key",
          alg,
        })),
        excludeCredentials: request.known.map((id) => ({
          type: "public-key",
          id: toBytes(id),
        })),
        // The login page doesn't know who is there, so the device has to remember the passkey itself.
        authenticatorSelection: {
          residentKey: "required",
          requireResidentKey: true,
          userVerification: "required",
        },
        attestation: "none",
        timeout: patienceMs,
      },
    })
    .catch((error: unknown) => {
      throw new Problem(whyNotAdded(error), 0, { cause: error });
    });
  // Not every browser and password manager listens to the signal.
  signal.throwIfAborted();
  const { response } = credential as PublicKeyCredential;
  await send("/api/passkeys/add", {
    name,
    clientData: toText(response.clientDataJSON),
    attestation: toText(
      (response as AuthenticatorAttestationResponse).attestationObject,
    ),
  });
}

function whyNotAdded(error: unknown): string {
  switch ((error as { name?: string } | undefined)?.name) {
    case "InvalidStateError":
      return "This device has a passkey for SnakeDen already.";
    case "ConstraintError":
    case "NotSupportedError":
      return "This device can't make a passkey. Set up a screen lock on it first.";
    case "SecurityError":
      return "Passkeys don't work at this address. SnakeDen needs one with a name, not only numbers.";
    default:
      // The browser doesn't say whether the person said no.
      return "No passkey was added. Try again.";
  }
}

/** What the den needs to ask for a passkey. Undefined when it knows none. */
export async function beginLogin(): Promise<PasskeyRequest | undefined> {
  const path = "/api/login/passkey/begin";
  return (await send<{ request?: PasskeyRequest }>(path)).request;
}

/** Whether the browser can suggest passkeys in the field for the password. */
export async function canSuggest(): Promise<boolean> {
  try {
    return await PublicKeyCredential.isConditionalMediationAvailable();
  } catch {
    return false;
  }
}

/**
 * Lets the person choose a passkey, and logs in with it. After a click, nothing may come between that and
 * this call, because Safari then asks for another click.
 */
export async function logInWithPasskey(
  { challenge, rpId }: PasskeyRequest,
  options: Pick<CredentialRequestOptions, "mediation" | "signal"> = {},
): Promise<void> {
  const credential = (await navigator.credentials.get({
    ...options,
    publicKey: {
      challenge: toBytes(challenge),
      rpId,
      userVerification: "required",
      timeout: patienceMs,
    },
  })) as PublicKeyCredential;
  const response = credential.response as AuthenticatorAssertionResponse;
  await send("/api/login/passkey", {
    id: toText(credential.rawId),
    clientData: toText(response.clientDataJSON),
    authenticatorData: toText(response.authenticatorData),
    signature: toText(response.signature),
  });
}

function toBytes(text: string): Uint8Array<ArrayBuffer> {
  const plain = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(plain, (letter) => letter.charCodeAt(0));
}

function toText(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}
