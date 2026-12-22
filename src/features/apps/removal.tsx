import { CircleCheckIcon, Trash2Icon } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useState } from "react";
import { Link } from "wouter";
import { Problem } from "@/core/drivers.ts";
import type { App, Operation } from "@/core/types.ts";
import { load, send } from "@/web/api.ts";
import { joinNames } from "@/web/apps.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { EmptyState, ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/web/components/ui/alert-dialog.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import { formatBytes } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { useCloseOnBack } from "@/web/navigation.ts";
import type { Removal } from "./install/shared.ts";
import { outcomeMark } from "./use-kept-focus.ts";

/** What was agreed to here, by the id of the app. After it is gone, nobody else knows about its data. */
const agreed = new Map<
  string,
  { deleteData: boolean } & Pick<Removal, "data">
>();

/** What has become of the data of an app that was removed here. Undefined when nobody can say. */
function whereDataIs(id: string, machine: string): string | undefined {
  const { deleteData, data } = agreed.get(id) ?? {};
  if (!data) return undefined;
  if (deleteData) return "Its data was deleted too.";
  const place = data.folders ? `, in ${joinNames(data.folders)}` : "";
  return `Its data is still on ${machine}${place}.`;
}

/** At the end of the page, away from the buttons for every day. */
export function RemoveApp({ app, disabled }: { app: App; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-6 flex border-t pt-4">
      <Button
        variant="ghost"
        disabled={disabled}
        focusableWhenDisabled
        className="-ml-2 text-muted-foreground"
        onClick={() => setOpen(true)}
      >
        <Trash2Icon />
        Remove app
      </Button>
      <RemovalDialog app={app} open={open} onClose={() => setOpen(false)} />
    </div>
  );
}

export function RemovalDialog({
  app: { id, name },
  open,
  onClose,
}: {
  app: Pick<App, "id" | "name">;
  open: boolean;
  onClose: () => void;
}) {
  const [removal, setRemoval] = useState<Removal>();
  const [deleteData, setDeleteData] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [pending, setPending] = useState(false);

  const look = useCallback(
    async (signal?: AbortSignal): Promise<Removal | undefined> => {
      try {
        const found = await load<Removal>(
          `/api/apps/removal?${new URLSearchParams({ id })}`,
          signal,
        );
        setRemoval(found);
        return found;
      } catch (error) {
        if (signal?.aborted) return undefined;
        if (!(error instanceof Problem)) throw error;
        setProblem(error.message);
        return undefined;
      }
    },
    [id],
  );

  useEffect(() => {
    if (!open) return;
    setRemoval(undefined);
    setDeleteData(false);
    setProblem(undefined);
    const leaving = new AbortController();
    void look(leaving.signal);
    return () => leaving.abort();
  }, [open, look]);

  useCloseOnBack(open, () => {
    if (!pending) onClose();
  });

  async function remove() {
    setPending(true);
    setProblem(undefined);
    try {
      if (!removal) {
        await look();
        return;
      }
      await send("/api/apps/remove", { id, seen: removal.id, deleteData });
      agreed.set(id, { deleteData, data: removal.data });
      onClose();
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      setProblem(error.message);
      if (error.status !== 409) return;
      const now = await look();
      // Nobody has agreed to delete what is there now.
      if (now && now.id !== removal?.id) setDeleteData(false);
    } finally {
      setPending(false);
    }
  }

  const { data, files = [], secrets = 0 } = removal ?? {};
  const canDelete = data?.bytes !== undefined && !data.keptBecause;
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !pending) onClose();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {name}?</AlertDialogTitle>
          <AlertDialogDescription>
            {/* Only an install that stopped early has no files, so it never ran. */}
            {removal && files.length === 0
              ? "It disappears from your apps."
              : "It stops, and its files are removed from Git."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {!removal && !problem && (
          <p
            role="status"
            className="flex items-center gap-2 text-muted-foreground"
          >
            <Spinner />
            Loading
          </p>
        )}
        {canDelete && (
          <fieldset disabled={pending} className="-my-1 min-w-0">
            <legend className="sr-only">The app's data</legend>
            <DataOption
              checked={!deleteData}
              onChoose={() => setDeleteData(false)}
              title="Keep its data"
            >
              {/* Only an app from the catalog can use it again, so this doesn't promise that. */}
              You'll find it under "Kept data" on the Apps page.
            </DataOption>
            <DataOption
              checked={deleteData}
              onChoose={() => setDeleteData(true)}
              title={`Delete its data too (${formatBytes(data.bytes!)})`}
            >
              {secrets > 0 && "Its passwords go too. "}
              This can't be undone.
            </DataOption>
          </fieldset>
        )}
        {data?.keptBecause && (
          <p className="[overflow-wrap:anywhere]">
            Its data stays. {data.keptBecause}
          </p>
        )}
        {problem && (
          <div role="alert">
            <ProblemNote>{problem}</ProblemNote>
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
          <Button
            variant={removal || !problem ? "destructive" : "default"}
            disabled={pending || (!removal && !problem)}
            focusableWhenDisabled
            onClick={remove}
          >
            {pending && <Spinner />}
            {!removal && problem
              ? "Try again"
              : deleteData
                ? "Remove app and data"
                : "Remove app"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function DataOption({
  checked,
  onChoose,
  title,
  children,
}: {
  checked: boolean;
  onChoose: () => void;
  title: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <label className="flex min-h-11 cursor-pointer items-start gap-3 py-1.5">
      <input
        type="radio"
        name="data"
        checked={checked}
        onChange={onChoose}
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-text`}
        className="mt-0.5 size-4 shrink-0 accent-primary outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
      />
      <span className="min-w-0">
        <span id={`${id}-title`} className="block font-medium">
          {title}
        </span>
        <span id={`${id}-text`} className="block text-muted-foreground">
          {children}
        </span>
      </span>
    </label>
  );
}

/** Takes the place of an app that is being removed or was removed, until the person leaves. */
export function RemovedScreen({
  operation,
  icon,
}: {
  operation: Operation;
  /** As the page showed it before. */
  icon?: string;
}) {
  const { status, target } = operation;
  const [machineId] = target.id.split("/");
  const machine = useDen("machines")?.find(({ id }) => id === machineId);
  const isGone = status === "succeeded";
  return (
    <>
      <PageHeader
        title={target.name}
        icon={<AppIcon name={target.name} src={icon} size="lg" />}
        back={{ href: "/apps", label: "Apps" }}
      />
      <Card>
        {isGone ? (
          <div
            {...{ [outcomeMark]: "" }}
            role="group"
            aria-label={`${target.name} was removed`}
            tabIndex={-1}
            className="outline-none"
          >
            <EmptyState
              icon={<CircleCheckIcon />}
              title={`${target.name} was removed`}
              action={
                <Link href="/apps" className={buttonVariants()}>
                  Go to Apps
                </Link>
              }
            >
              {whereDataIs(target.id, machine?.name ?? "its machine")}
            </EmptyState>
          </div>
        ) : (
          <div className="p-4">
            <OperationProgress operation={operation} />
          </div>
        )}
      </Card>
    </>
  );
}
