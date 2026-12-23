import { type SubmitEvent, useState } from "react";
import { Problem } from "@/core/drivers.ts";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/web/components/ui/dialog.tsx";
import { Input } from "@/web/components/ui/input.tsx";
import { useCloseOnBack } from "@/web/navigation.ts";

/** Asks for another name. The dialog waits for `save`, and stays open when that throws a `Problem`. */
export function RenameDialog({
  title,
  name,
  maxLength,
  open,
  onOpenChange,
  save,
}: {
  /** For example "Rename device" */
  title: string;
  name: string;
  maxLength: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  save: (name: string) => Promise<unknown>;
}) {
  useCloseOnBack(open, () => onOpenChange(false));
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string>();

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get("name"));
    setPending(true);
    setProblem(undefined);
    try {
      await save(name);
      onOpenChange(false);
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      setProblem(error.message);
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false}>
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
          </DialogHeader>
          <Input
            name="name"
            aria-label="Name"
            aria-invalid={problem !== undefined}
            defaultValue={name}
            maxLength={maxLength}
            required
          />
          {problem && (
            <p role="alert" className="text-destructive">
              {problem}
            </p>
          )}
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>
              Cancel
            </DialogClose>
            <Button type="submit" disabled={pending}>
              {pending && <Spinner />}
              Save name
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
