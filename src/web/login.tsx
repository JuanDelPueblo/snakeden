import { EyeIcon, EyeOffIcon } from "lucide-react";
import { type SubmitEvent, useEffect, useRef, useState } from "react";
import { Problem } from "@/core/drivers.ts";
import { send } from "@/web/api.ts";
import { Mark } from "@/web/components/mark.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { Input } from "@/web/components/ui/input.tsx";
import { Label } from "@/web/components/ui/label.tsx";
import { connect, useLive } from "@/web/live.ts";

export function LoginScreen() {
  const isExpired = useLive("isExpired");
  const [visible, setVisible] = useState(false);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string>();
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    document.title = "Log in · SnakeDen";
  }, []);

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
      setProblem(error.message);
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
              autoComplete="current-password"
              autoFocus
              required
              aria-invalid={problem !== undefined}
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
            {problem}
          </p>
          <Button type="submit" size="lg" disabled={pending} className="mt-2">
            {pending && <Spinner />}
            Log in
          </Button>
        </form>
      </div>
    </main>
  );
}
