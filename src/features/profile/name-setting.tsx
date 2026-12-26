import { type SubmitEvent, useState } from "react";
import { useAction } from "@/web/api.ts";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { Input } from "@/web/components/ui/input.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { useDen } from "@/web/live.ts";

/** What Home calls the person. */
export function NameSetting() {
  const saved = useDen("profile")?.name ?? "";
  /** Undefined until someone types, so that a name saved on another device shows up. */
  const [typed, setTyped] = useState<string>();
  const { run, pending } = useAction("/api/profile");
  const name = typed ?? saved;
  const isNew = name.trim() !== saved;

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!isNew) return;
    const reply = await run({ name });
    if (reply === undefined) return;
    setTyped(undefined);
    toast.add({
      type: "success",
      title: name.trim() ? "Name saved" : "Name removed",
    });
  }

  return (
    <SectionCard title="You">
      <form onSubmit={save} className="flex flex-wrap items-end gap-2">
        <label className="min-w-0 grow basis-60">
          <span className="mb-1.5 block font-medium">
            Name on Home (optional)
          </span>
          <Input
            value={name}
            maxLength={40}
            autoComplete="given-name"
            onChange={({ target }) => setTyped(target.value)}
          />
        </label>
        <Button
          type="submit"
          variant="outline"
          disabled={!isNew || pending}
          focusableWhenDisabled
        >
          Save name
        </Button>
      </form>
    </SectionCard>
  );
}
