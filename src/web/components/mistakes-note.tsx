import { ArrowUpRightIcon } from "lucide-react";
import type { MistakeInGit } from "@/core/types.ts";
import { ProblemNote } from "@/web/components/notes.tsx";

/** What somebody has to correct in the config repo, each with the way to its line there. */
export function MistakesNote({
  mistakes,
  title,
}: {
  mistakes: MistakeInGit[];
  /** What waits until then. */
  title: string;
}) {
  return (
    <ProblemNote title={title}>
      <ul className="mt-1 flex flex-col gap-2.5">
        {mistakes.map(({ path, line, text, url }) => (
          <li key={`${path} ${line} ${text}`}>
            <Place path={path} line={line} url={url} />
            <p>{text}</p>
          </li>
        ))}
      </ul>
    </ProblemNote>
  );
}

function Place({ path, line, url }: Omit<MistakeInGit, "text">) {
  const words = `${path}${line === undefined ? "" : `, line ${line}`}`;
  if (!url) return <p className="font-medium">{words}</p>;
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 font-medium underline decoration-foreground/35 underline-offset-3 hover:decoration-current pointer-coarse:py-2"
    >
      {words}
      <ArrowUpRightIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="sr-only"> on GitHub (opens in a new tab)</span>
    </a>
  );
}
