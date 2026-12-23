import { KeyRoundIcon, PlusIcon, XIcon } from "lucide-react";
import { useId, useRef } from "react";
import { List, ListRow } from "@/web/components/list.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { Input } from "@/web/components/ui/input.tsx";

/** What a person has typed so far. It stays in the memory of this page, and goes only to the den. */
export type SecretDraft = {
  id: string;
  /** Set for one that Git has already. */
  isKnown: boolean;
  name: string;
  value: string;
};

let count = 0;
const newDraft = (name = ""): SecretDraft => ({
  ...{ id: `${count++}`, isKnown: name !== "" },
  ...{ name, value: "" },
});

/** Why these can't be saved yet. */
export function secretProblems(
  drafts: SecretDraft[],
  known: string[],
): string[] {
  const names = drafts.map(({ name }) => name.trim());
  return drafts.flatMap(({ isKnown, value }, i) => {
    const name = names[i]!;
    if (name === "" && value === "") return [];
    if (!/^[A-Za-z_]\w*$/.test(name)) {
      return "Use only letters, digits and underscores in the name of a secret.";
    }
    const isTwice =
      names.indexOf(name) !== i || (!isKnown && known.includes(name));
    if (isTwice) return `${name} is already in the list.`;
    return value === "" ? `Enter a value for ${name}.` : [];
  });
}

export const filledSecrets = (drafts: SecretDraft[]) =>
  drafts
    .filter(({ name, value }) => name.trim() !== "" && value !== "")
    .map(({ name, value }) => ({ name: name.trim(), value }));

/** The names of the secrets of an app. Nobody can read a value here, only replace it. */
export function SecretsCard({
  names,
  drafts,
  onChange,
}: {
  names: string[];
  drafts: SecretDraft[];
  onChange: (drafts: SecretDraft[]) => void;
}) {
  const label = useId();
  const list = useRef<HTMLDivElement>(null);
  const change = (id: string, next: Partial<SecretDraft>) =>
    onChange(drafts.map((one) => (one.id === id ? { ...one, ...next } : one)));
  function remove(id: string) {
    onChange(drafts.filter((one) => one.id !== id));
    list.current?.focus();
  }

  const fieldFor = (draft: SecretDraft) => (
    <div className="flex items-center gap-2">
      <Input
        type="password"
        aria-label={`New value for ${draft.name || "the new secret"}`}
        placeholder="New value"
        autoComplete="new-password"
        // The person has just asked for it.
        autoFocus={draft.isKnown}
        value={draft.value}
        onChange={(event) => change(draft.id, { value: event.target.value })}
      />
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={
          draft.isKnown ? `Keep ${draft.name} as it is` : "Remove this secret"
        }
        onClick={() => remove(draft.id)}
      >
        <XIcon />
      </Button>
    </div>
  );

  return (
    <SectionCard
      title="Secrets"
      description="Nobody can read their values here. You can only replace them."
      padded={false}
    >
      <div ref={list} tabIndex={-1} className="outline-none">
        <List label="Secrets">
          {names.map((name) => {
            const draft = drafts.find(
              (one) => one.isKnown && one.name === name,
            );
            return (
              <ListRow
                key={name}
                icon={
                  <KeyRoundIcon
                    aria-hidden
                    className="size-4 shrink-0 text-muted-foreground"
                  />
                }
                title={
                  <span className="font-mono text-[0.8125rem]">{name}</span>
                }
                detail={
                  draft && <div className="pt-1.5">{fieldFor(draft)}</div>
                }
                actions={
                  !draft && (
                    <Button
                      size="sm"
                      variant="outline"
                      aria-label={`Change value of ${name}`}
                      onClick={() => onChange([...drafts, newDraft(name)])}
                    >
                      Change value
                    </Button>
                  )
                }
              />
            );
          })}
          {drafts
            .filter(({ isKnown }) => !isKnown)
            .map((draft) => (
              <li
                key={draft.id}
                className="grid gap-2 px-4 py-3 sm:grid-cols-2"
              >
                <Input
                  aria-label="Name of the new secret"
                  placeholder="NAME"
                  autoCapitalize="characters"
                  autoComplete="off"
                  autoFocus
                  spellCheck={false}
                  className="font-mono"
                  value={draft.name}
                  onChange={(event) =>
                    change(draft.id, { name: event.target.value })
                  }
                />
                {fieldFor(draft)}
              </li>
            ))}
        </List>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t px-4 py-3">
        <Button
          size="sm"
          variant="outline"
          onClick={() => onChange([...drafts, newDraft()])}
        >
          <PlusIcon />
          Add secret
        </Button>
        <p id={label} className="min-w-0 grow basis-60 text-muted-foreground">
          Use it in the file as {"${NAME}"}.
        </p>
      </div>
    </SectionCard>
  );
}
