import { CopyIcon } from "lucide-react";
import { type ReactNode, type Ref, useId } from "react";
import { Button } from "@/web/components/ui/button.tsx";
import { toast } from "@/web/components/ui/toast.tsx";

/** A command for a terminal, with a button that copies it. */
export function Command({
  children,
  command,
  note,
  buttonRef,
  isMain = false,
}: {
  /** Says where to paste it. */
  children: ReactNode;
  command: string;
  /** Next to the button. */
  note?: ReactNode;
  buttonRef?: Ref<HTMLButtonElement>;
  /** Copying it is what the page is for. */
  isMain?: boolean;
}) {
  const instruction = useId();

  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      toast.add({ type: "success", title: "Command copied" });
    } catch {
      toast.add({
        type: "error",
        title: "Couldn't copy the command. Select it and copy it yourself.",
      });
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <p id={instruction}>{children}</p>
      <code className="block rounded-lg bg-muted px-3 py-2.5 font-mono text-[0.8125rem] leading-relaxed [overflow-wrap:anywhere] select-all">
        {command}
      </code>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Button
          ref={buttonRef}
          variant={isMain ? "default" : "outline"}
          aria-describedby={instruction}
          onClick={copy}
        >
          <CopyIcon />
          Copy command
        </Button>
        {note && <p className="text-muted-foreground">{note}</p>}
      </div>
    </div>
  );
}
