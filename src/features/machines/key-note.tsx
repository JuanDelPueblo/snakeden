import type { Machine } from "@/core/types.ts";
import { useAction } from "@/web/api.ts";
import { ProblemNote } from "@/web/components/notes.tsx";
import { Button } from "@/web/components/ui/button.tsx";

/** Shown until Git names the key of a machine. Nobody can give its apps a secret before that. */
export function KeyNote({ machine }: { machine: Machine }) {
  const { run, pending } = useAction("/api/machines/save-key");
  const { id, name, missingKey } = machine;
  if (!missingKey) return null;
  const { publicKey, hasOther } = missingKey;
  if (hasOther) {
    return (
      <ProblemNote title={`Git has the secrets of ${name} for another key`}>
        <p className="[overflow-wrap:anywhere]">
          The machine can't open them. Give it its old key, or encrypt them
          again for{" "}
          <code className="font-mono text-[0.8125rem]">{publicKey}</code>.
        </p>
      </ProblemNote>
    );
  }
  return (
    <ProblemNote
      level="info"
      title={`Git doesn't know the key of ${name} yet`}
      action={
        <Button
          size="sm"
          variant="outline"
          disabled={pending}
          focusableWhenDisabled
          onClick={() => run({ id, publicKey })}
        >
          Save key in Git
        </Button>
      }
    >
      Its apps need that for their secrets. Only the machine can open them then.
    </ProblemNote>
  );
}
