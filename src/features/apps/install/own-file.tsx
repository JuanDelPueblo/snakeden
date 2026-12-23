import { useId, useRef } from "react";
import { ProblemNote } from "@/web/components/notes.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { Textarea } from "@/web/components/ui/textarea.tsx";
import { goToLine, WholeFile } from "../whole-file.tsx";
import { MistakeText } from "./fields.tsx";
import type { AnswerMistake } from "./shared.ts";

export type Pasted = { compose: string; env: string };

/** The Compose file that somebody pastes, and what is wrong in it. */
export function OwnFile({
  pasted: { compose, env },
  mistakes,
  onChange,
}: {
  pasted: Pasted;
  mistakes: AnswerMistake[];
  onChange: (next: Partial<Pasted>) => void;
}) {
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const inFile = mistakes.filter((one) => one.field !== "env");
  const inEnv = mistakes.find((one) => one.field === "env");
  return (
    <>
      <SectionCard
        title="Compose file"
        description="The makers of most apps have one on their website."
      >
        <div className="flex flex-col gap-3 [&_textarea]:min-h-72">
          <WholeFile
            label="Text of the Compose file"
            text={compose}
            onChange={(next) => onChange({ compose: next })}
            field={(element) => {
              field.current = element;
            }}
          />
          {inFile.map(({ line, text }) => (
            <ProblemNote
              key={`${line} ${text}`}
              title={line && `Line ${line}`}
              action={
                line && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => goToLine(field.current!, line)}
                  >
                    Go to line
                  </Button>
                )
              }
            >
              {text}
            </ProblemNote>
          ))}
        </div>
      </SectionCard>
      <SectionCard title="Settings">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={id} className="font-medium">
            What is in .env
            <span className="font-normal text-muted-foreground">
              {" "}
              (optional)
            </span>
          </label>
          <Textarea
            id={id}
            aria-invalid={inEnv ? true : undefined}
            aria-describedby={`${id}-hint`}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={env}
            onChange={({ target }) => onChange({ env: target.value })}
            className="max-h-96 font-mono text-base md:text-xs"
          />
          {inEnv && (
            <MistakeText>
              {inEnv.line && `Line ${inEnv.line}: `}
              {inEnv.text}
            </MistakeText>
          )}
          <p
            id={`${id}-hint`}
            className="text-[0.8125rem] text-muted-foreground"
          >
            Some apps have a second file with settings. Passwords in it are
            encrypted.
          </p>
        </div>
      </SectionCard>
    </>
  );
}
