import { EyeIcon, EyeOffIcon, KeyRoundIcon } from "lucide-react";
import {
  type SubmitEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { Problem } from "@/core/drivers.ts";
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

export function LoginScreen() {
  const isExpired = useLive("isExpired");
  const [visible, setVisible] = useState(false);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<{
    text: string;
    ofPassword?: boolean;
  }>();
  /** Whether SnakeDen has a passkey, and the browser can use it. */
  const [canUsePasskey, setCanUsePasskey] = useState(false);
  const suggesting = useRef<AbortController>(undefined);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    document.title = "Log in · SnakeDen";
  }, []);

  /** Lets the browser offer a passkey in the field for the password, for as long as the page is open. */
  const suggest = useCallback(async () => {
    if (!hasPasskeys()) return;
    const stop = new AbortController();
    suggesting.current = stop;
    while (!stop.signal.aborted) {
      // Without an answer there is still the password, and that says what is wrong.
      const request = await beginLogin().catch(() => undefined);
      if (stop.signal.aborted) return;
      setCanUsePasskey(request !== undefined);
      if (!request || !(await canSuggest())) return;
      const old = AbortSignal.timeout(renewMs);
      try {
        const signal = AbortSignal.any([stop.signal, old]);
        await logInWithPasskey(request, { mediation: "conditional", signal });
        return connect();
      } catch (error) {
        if (stop.signal.aborted) return;
        if (error instanceof Problem) setProblem({ text: error.message });
        // The browser doesn't want to, and would say so again and again.
        else if (!old.aborted) return;
      }
    }
  }, []);
  useEffect(() => {
    void suggest();
    return () => suggesting.current?.abort();
  }, [suggest]);

  async function askForPasskey() {
    // A browser asks for one thing at a time.
    suggesting.current?.abort();
    setPending(true);
    setProblem(undefined);
    try {
      const request = await beginLogin();
      if (!request) {
        throw new Problem(
          "SnakeDen has no passkeys anymore. Use your password.",
          404,
        );
      }
      await logInWithPasskey(request);
      connect();
    } catch (error) {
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
    setPending(true);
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
    <main className="grid min-h-dvh place-items-center px-6 pt-[env(safe-area-inset-top)] pb-[max(12vh,env(safe-area-inset-bottom))]">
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
              className="h-11 bg-card pr-12"
            />
            <Button
              variant="ghost"
              size="icon"
              aria-label={visible ? "Hide password" : "Show password"}
              onClick={() => setVisible(!visible)}
              className="absolute inset-y-0 right-1 my-auto text-muted-foreground"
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
          <Button type="submit" size="lg" disabled={pending} className="mt-2">
            {pending && <Spinner />}
            Log in
          </Button>
          {/* The page stays where it is when the button shows up. */}
          <div className="min-h-12">
            {canUsePasskey && (
              <Button
                variant="outline"
                size="lg"
                disabled={pending}
                onClick={askForPasskey}
                className="w-full"
              >
                <KeyRoundIcon />
                Use passkey
              </Button>
            )}
          </div>
        </form>
      </div>
    </main>
  );
}
