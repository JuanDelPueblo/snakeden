import { useDen } from "@/web/live.ts";

/** The top of Home: a greeting for the person using it. */
export function Greeting() {
  const name = useDen("profile")?.name;
  return (
    <p className="text-2xl font-semibold tracking-tight text-balance [overflow-wrap:anywhere]">
      {name ? `Welcome, ${name}` : "Welcome"}
    </p>
  );
}
