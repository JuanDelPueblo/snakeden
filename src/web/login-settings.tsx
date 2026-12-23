import {
  EllipsisVerticalIcon,
  KeyRoundIcon,
  PencilIcon,
  Trash2Icon,
} from "lucide-react";
import {
  type SubmitEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { browserName } from "@/core/browser-name.ts";
import { Problem } from "@/core/drivers.ts";
import type { Passkey } from "@/core/passkeys.ts";
import { load, send } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { RenameDialog } from "@/web/components/rename-dialog.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/web/components/ui/dialog.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu.tsx";
import { Input } from "@/web/components/ui/input.tsx";
import { Label } from "@/web/components/ui/label.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { useLive } from "@/web/live.ts";
import { useCloseOnBack } from "@/web/navigation.ts";
import { addPasskey, hasPasskeys } from "@/web/passkeys.ts";

const longestName = 40;

/** What opens SnakeDen: the passkeys, and always the password. */
export function LoginSettings() {
  const connected = useLive("connected");
  const [passkeys, setPasskeys] = useState<Passkey[]>();
  const [problem, setProblem] = useState<string>();
  const [adding, setAdding] = useState(false);

  const reload = useCallback(async () => {
    try {
      const { passkeys } = await load<{ passkeys: Passkey[] }>("/api/passkeys");
      setPasskeys(passkeys);
      setProblem(undefined);
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      setProblem(error.message);
    }
  }, []);
  useEffect(() => {
    if (connected) void reload();
  }, [connected, reload]);

  return (
    <SectionCard title="Login" padded={false}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 pt-1 pb-4">
        <div className="min-w-0 grow basis-60">
          <h3 className="font-medium">Passkeys</h3>
          <p className="text-muted-foreground">
            {hasPasskeys()
              ? "Log in with your fingerprint, your face or the screen lock."
              : "This browser doesn't support passkeys."}
          </p>
        </div>
        {hasPasskeys() && (
          <Button variant="outline" onClick={() => setAdding(true)}>
            <KeyRoundIcon />
            Add passkey
          </Button>
        )}
      </div>
      {problem && (
        <div className="px-4 pb-4">
          <ProblemNote
            action={
              <Button variant="outline" size="sm" onClick={reload}>
                Try again
              </Button>
            }
          >
            {problem}
          </ProblemNote>
        </div>
      )}
      {!passkeys && !problem && <ListSkeleton rows={1} />}
      {passkeys && passkeys.length > 0 && (
        <div className="border-t border-border/70">
          <List label="Passkeys">
            {passkeys.map((passkey) => (
              <PasskeyRow
                key={passkey.id}
                passkey={passkey}
                onChange={reload}
              />
            ))}
          </List>
        </div>
      )}
      <div className="border-t border-border/70 px-4 py-3">
        <h3 className="font-medium">Password</h3>
        <p className="text-muted-foreground">
          It always works, also without a passkey. To change it, open the
          settings of the app SnakeDen, and replace DEN_PASSWORD under
          "Secrets".
        </p>
      </div>
      <AddDialog open={adding} onOpenChange={setAdding} onAdd={reload} />
    </SectionCard>
  );
}

function AddDialog({
  open,
  onOpenChange,
  onAdd,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdd: () => Promise<void>;
}) {
  useCloseOnBack(open, () => onOpenChange(false));
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false}>
        {/* A form of its own, so that nobody finds the password in it the next time. */}
        <AddForm onClose={() => onOpenChange(false)} onAdd={onAdd} />
      </DialogContent>
    </Dialog>
  );
}

function AddForm({
  onClose,
  onAdd,
}: {
  onClose: () => void;
  onAdd: () => Promise<void>;
}) {
  const id = useId();
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<{
    text: string;
    ofPassword: boolean;
  }>();
  const password = useRef<HTMLInputElement>(null);

  async function add(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const name = String(fields.get("name")).trim();
    setPending(true);
    setProblem(undefined);
    try {
      await addPasskey(name, String(fields.get("password")));
      toast.add({ type: "success", title: "Passkey added" });
      await onAdd();
      onClose();
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      const ofPassword = error.status === 403;
      setProblem({ text: error.message, ofPassword });
      if (ofPassword) password.current?.select();
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={add} className="grid gap-4">
      <DialogHeader>
        <DialogTitle>Add passkey</DialogTitle>
        <DialogDescription>
          Enter your password first. Your device then asks you to confirm.
        </DialogDescription>
      </DialogHeader>
      {/* Password managers look up the password by this name. */}
      <input
        hidden
        readOnly
        autoComplete="username"
        name="username"
        value="snakeden"
      />
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-password`}>Password</Label>
        <Input
          ref={password}
          id={`${id}-password`}
          name="password"
          type="password"
          autoComplete="current-password"
          required
          aria-invalid={problem?.ofPassword}
          aria-describedby={problem && `${id}-problem`}
        />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-name`}>Name of the passkey</Label>
        <Input
          id={`${id}-name`}
          name="name"
          defaultValue={browserName(navigator.userAgent)}
          maxLength={longestName}
          required
        />
      </div>
      {problem && (
        <p id={`${id}-problem`} role="alert" className="text-destructive">
          {problem.text}
        </p>
      )}
      <DialogFooter>
        <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
        <Button type="submit" disabled={pending} focusableWhenDisabled>
          {pending && <Spinner />}
          Add passkey
        </Button>
      </DialogFooter>
    </form>
  );
}

function PasskeyRow({
  passkey: { id, name, addedAt, usedAt },
  onChange,
}: {
  passkey: Passkey;
  onChange: () => Promise<void>;
}) {
  const [renaming, setRenaming] = useState(false);

  const remove = () =>
    confirm({
      title: `Remove the passkey "${name}"?`,
      description:
        "Then nobody can log in with it anymore. Your device may still offer it until you delete it there.",
      action: "Remove passkey",
      destructive: true,
      async run() {
        await send("/api/passkeys/remove", { id });
        await onChange();
      },
    });

  return (
    <>
      <ListRow
        icon={
          <KeyRoundIcon
            aria-hidden
            className="size-5 shrink-0 text-muted-foreground"
          />
        }
        title={name}
        detail={
          <>
            Added <RelativeTime at={addedAt} />,{" "}
            {usedAt ? (
              <>
                last used <RelativeTime at={usedAt} />
              </>
            ) : (
              "not used yet"
            )}
          </>
        }
        actions={
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`More for the passkey ${name}`}
                  className="-mr-2 text-muted-foreground"
                />
              }
            >
              <EllipsisVerticalIcon />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-auto min-w-44">
              <DropdownMenuItem onClick={() => setRenaming(true)}>
                <PencilIcon />
                Rename passkey
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onClick={remove}>
                <Trash2Icon />
                Remove passkey
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        }
      />
      <RenameDialog
        title="Rename passkey"
        name={name}
        maxLength={longestName}
        open={renaming}
        onOpenChange={setRenaming}
        save={async (name) => {
          await send("/api/passkeys/rename", { id, name });
          await onChange();
        }}
      />
    </>
  );
}
