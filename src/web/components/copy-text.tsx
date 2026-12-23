import { CopyIcon } from "lucide-react";
import { Button } from "@/web/components/ui/button.tsx";
import { toast } from "@/web/components/ui/toast.tsx";

/** A short text that people need elsewhere, such as an address, with a button that copies it. */
export function CopyText({
  what,
  children: text,
}: {
  /** For the message, such as "Address". */
  what: string;
  children: string;
}) {
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      toast.add({ type: "success", title: `${what} copied` });
    } catch {
      toast.add({
        type: "error",
        title: `Couldn't copy ${text}. Select the text and copy it yourself.`,
      });
    }
  }
  return (
    <span className="flex items-center gap-1">
      <span className="min-w-0 [overflow-wrap:anywhere] select-all">
        {text}
      </span>
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        className="-my-1 text-muted-foreground"
        aria-label={`Copy ${text}`}
        onClick={copy}
      >
        <CopyIcon />
      </Button>
    </span>
  );
}
