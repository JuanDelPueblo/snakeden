import { useDen } from "@/web/live.ts";

/** The top of Home: a greeting for the person using it. */
export function Greeting() {
  const name = useDen("profile")?.name;
  return (
    <p className="text-[1.75rem] leading-tight font-semibold tracking-tight text-balance md:text-3xl [overflow-wrap:anywhere]">
      {name ? `Welcome, ${name}` : "Welcome"}
    </p>
  );
}
