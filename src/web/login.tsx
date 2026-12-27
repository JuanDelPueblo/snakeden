import { EyeIcon, EyeOffIcon, KeyRoundIcon } from "lucide-react";
import {
  type SubmitEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { Problem } from "@/core/drivers.ts";
import type { PasskeyRequest } from "@/core/passkeys.ts";
import { send } from "@/web/api.ts";
import { Mark } from "@/web/components/mark.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { Input } from "@/web/components/ui/input.tsx";
import { Label } from "@/web/components/ui/label.tsx";
import { connect, useLive } from "@/web/live.ts";
import {
  beginLogin,
  canSuggest,
  hasPasskeys,
  logInWithPasskey,
} from "@/web/passkeys.ts";

/** Before the challenge of the den ends. */
const renewMs = 10 * 60 * 1000;
/** How long to wait after a question that the den didn't answer. */
const retryMs = 5 * 1000;

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

export function LoginScreen() {
  const isExpired = useLive("isExpired");
  const [visible, setVisible] = useState(false);
  const [pending, setPending] = useState<"password" | "passkey" | false>(false);
  const [problem, setProblem] = useState<{
    text: string;
    ofPassword?: boolean;
  }>();
  /** Whether SnakeDen has a passkey, and the browser can use it. */
  const [canUsePasskey, setCanUsePasskey] = useState(false);
  const suggesting = useRef<AbortController>(undefined);
  /** What a click on the button needs. Safari wants the browser to be asked at once. */
  const ready = useRef<{ request: PasskeyRequest; until: number }>(undefined);
  const passkeyButton = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    document.title = "Log in · SnakeDen";
  }, []);

  /** Asks the den what a passkey needs, and shows the button if there is any. */
  const prepare = useCallback(async () => {
    const until = Date.now() + renewMs;
    const request = await beginLogin();
    ready.current = request && { request, until };
    if (!request && document.activeElement === passkeyButton.current) {
      input.current?.focus();
    }
    setCanUsePasskey(request !== undefined);
    return request;
  }, []);

  /** Lets the browser offer a passkey in the field for the password, for as long as the page is open. */
  const suggest = useCallback(async () => {
    if (!hasPasskeys()) return;
    const stop = new AbortController();
    suggesting.current = stop;
    while (!stop.signal.aborted) {
      let request: PasskeyRequest | undefined;
      try {
        request = await prepare();
      } catch {
        // There is still the password, and that says what is wrong. The den may be back soon.
        await wait(retryMs, stop.signal);
        continue;
      }
      if (stop.signal.aborted || !request) return;
      const old = AbortSignal.timeout(renewMs);
      const signal = AbortSignal.any([stop.signal, old]);
      if (await canSuggest()) {
        try {
          await logInWithPasskey(request, { mediation: "conditional", signal });
          return connect();
        } catch (error) {
          if (stop.signal.aborted) return;
          if (error instanceof Problem) {
            setProblem({ text: error.message });
            continue;
          }
          // The browser may not want to, and would say so again and again.
        }
      }
      if (!old.aborted) await wait(renewMs, signal);
    }
  }, [prepare]);
  useEffect(() => {
    void suggest();
    return () => suggesting.current?.abort();
  }, [suggest]);

  async function askForPasskey() {
    // A browser asks for one thing at a time.
    suggesting.current?.abort();
    setPending("passkey");
    setProblem(undefined);
    try {
      const { request: held, until = 0 } = ready.current ?? {};
      const request = Date.now() < until ? held : await prepare();
      if (!request) {
        throw new Problem(
          "SnakeDen has no passkeys anymore. Use your password.",
          404,
        );
      }
      await logInWithPasskey(request);
      connect();
    } catch (error) {
      // The den doesn't take the same question again, for example after a restart.
      if (error instanceof Problem) ready.current = undefined;
      // The browser doesn't say whether the person said no.
      const text =
        error instanceof Problem
          ? error.message
          : "No passkey was used. Try again, or use your password.";
      setProblem({ text });
      setPending(false);
      void suggest();
    }
  }

  async function logIn(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const password = new FormData(event.currentTarget).get("password");
    setPending("password");
    setProblem(undefined);
    try {
      await send("/api/login", { password });
      // The app takes over as soon as the stream opens.
      connect();
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      setProblem({ text: error.message, ofPassword: true });
      setPending(false);
      input.current?.select();
    }
  }

  return (
    <main className="grid min-h-[calc(100dvh-var(--top-chrome))] place-items-center px-6 pt-[env(safe-area-inset-top)] pb-[max(12vh,env(safe-area-inset-bottom))]">
      <div className="w-full max-w-xs">
        <Mark className="size-12 text-primary" />
        <h1 className="mt-5 text-2xl font-semibold tracking-tight">
          Log in to SnakeDen
        </h1>
        {isExpired && (
          <p className="mt-2 text-muted-foreground">Your login has ended.</p>
        )}
        <form onSubmit={logIn} className="mt-6 flex flex-col gap-2">
          {/* Password managers want a name to file the password under. */}
          <input
            hidden
            readOnly
            autoComplete="username"
            name="username"
            value="snakeden"
          />
          <Label htmlFor="password">Password</Label>
          <div className="relative">
            <Input
              ref={input}
              id="password"
              name="password"
              type={visible ? "text" : "password"}
              autoComplete="current-password webauthn"
              autoFocus
              required
              aria-invalid={problem?.ofPassword}
              aria-describedby="login-problem"
              className="h-11 pr-12"
            />
            <Button
              variant="ghost"
              size="icon"
              aria-label={visible ? "Hide password" : "Show password"}
              onClick={() => setVisible(!visible)}
              className="absolute inset-y-0 right-1.5 my-auto size-8 text-muted-foreground pointer-coarse:right-0 pointer-coarse:size-11"
            >
              {visible ? <EyeOffIcon /> : <EyeIcon />}
            </Button>
          </div>
          <p
            id="login-problem"
            role="alert"
            className="text-destructive empty:hidden"
          >
            {problem?.text}
          </p>
          <Button
            type="submit"
            size="lg"
            disabled={pending !== false}
            className="mt-2"
          >
            {pending === "password" && <Spinner />}
            Log in
          </Button>
          {/* The page stays where it is when the button shows up. */}
          <div className="min-h-12">
            {canUsePasskey && (
              <Button
                ref={passkeyButton}
                variant="outline"
                size="lg"
                disabled={pending !== false}
                focusableWhenDisabled
                onClick={askForPasskey}
                className="w-full"
              >
                {pending === "passkey" ? <Spinner /> : <KeyRoundIcon />}
                Use passkey
              </Button>
            )}
          </div>
        </form>
      </div>
    </main>
  );
}
