import { useDeferredValue, useId, useMemo, useRef } from "react";
import { ProblemNote } from "@/web/components/notes.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { goToLine, WholeFile } from "../whole-file.tsx";
import { MistakeText } from "./fields.tsx";
import { composeMistakes } from "./form.ts";

/** The text of a Compose file that someone pastes or writes, with what is wrong in it. */
export function OwnFile({
  text,
  mistake,
  onChange,
}: {
  text: string;
  /** What was wrong when the person wanted to go on. */
  mistake?: string;
  onChange: (text: string) => void;
}) {
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const settled = useDeferredValue(text);
  const found = useMemo(() => composeMistakes(settled), [settled]);
  // The list below the text says the same, with a button that leads there.
  const isListed = found.some((one) => mistake?.endsWith(one.text));
  return (
    <SectionCard title="Compose file">
      <div className="flex flex-col gap-3 [&_textarea]:min-h-72">
        <WholeFile
          label="Compose file"
          describedBy={id}
          isWrong={mistake !== undefined}
          text={text}
          onChange={onChange}
          field={(element) => {
            field.current = element;
          }}
        />
        <div id={id} className="flex flex-col gap-3 empty:hidden">
          {mistake && !isListed && <MistakeText>{mistake}</MistakeText>}
          {found.map(({ line, text: what }) => (
            <ProblemNote
              key={`${line} ${what}`}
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
              {what}
            </ProblemNote>
          ))}
        </div>
      </div>
    </SectionCard>
  );
}
