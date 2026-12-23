import { ArrowUpRightIcon } from "lucide-react";
import type { Alert } from "@/core/types.ts";
import { ProblemNote } from "@/web/components/notes.tsx";
import { buttonVariants } from "@/web/components/ui/button.tsx";

/** An alert on the page that it leads to, with its reason and the way to where it's solved. */
export function AlertNote({
  alert: { level, title, text, link },
  withTitle = true,
}: {
  alert: Alert;
  /** Leave it out where the page says the same already. */
  withTitle?: boolean;
}) {
  return (
    <ProblemNote
      level={level}
      title={withTitle && title}
      action={
        link && (
          <a
            href={link.url}
            target="_blank"
            rel="noreferrer"
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            {link.label}
            <ArrowUpRightIcon aria-hidden />
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        )
      }
    >
      {text && <p className="whitespace-pre-line">{text}</p>}
    </ProblemNote>
  );
}
