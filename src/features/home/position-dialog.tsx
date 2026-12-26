import { type SubmitEvent, useState } from "react";
import { Button } from "@/web/components/ui/button.tsx";
import { Input } from "@/web/components/ui/input.tsx";
import { Select } from "@/web/components/form.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/web/components/ui/dialog.tsx";
import { useCloseOnBack } from "@/web/navigation.ts";
import { move, type Place, type Section, visible } from "./layout.ts";

export function PositionSelect({
  choices,
  index,
  setIndex,
}: {
  choices: { name: string }[];
  index: number;
  setIndex: (value: number) => void;
}) {
  if (!choices.length) return null;
  return (
    <label className="grid min-w-0 grid-cols-1 content-start gap-1.5">
      <span className="font-medium">Position</span>
      <Select
        value={String(index)}
        onChange={(value) => setIndex(Number(value))}
      >
        <option value={0}>First</option>
        {choices.map(({ name }, i) => (
          <option key={i} value={i + 1}>
            After {name}
          </option>
        ))}
      </Select>
    </label>
  );
}

/** A position can also be chosen without dragging, even when the destination is far off screen. */
export function PositionDialog({
  sections,
  from,
  change,
  close,
}: {
  sections: Section[];
  from: Place;
  change: (next: Section[], focus: Place) => void;
  close: () => void;
}) {
  const group = sections[from.section];
  const item = from.tile === undefined ? undefined : visible(group!)[from.tile];
  const [name, setName] = useState(group?.name ?? "");
  const [category, setCategory] = useState(from.section);
  const [index, setIndex] = useState(from.tile ?? from.section);
  const [removing, setRemoving] = useState(false);
  const [problem, setProblem] = useState<string>();
  useCloseOnBack(true, close);
  const other = from.section === 0 ? 1 : 0;
  const choices = item
    ? visible(sections[category]!).filter(({ id }) => id !== item.id)
    : sections.filter((one) => one !== group);
  const title = removing
    ? `Remove ${group!.name}?`
    : item
      ? `Move ${item.name}`
      : group
        ? "Edit section"
        : "Add section";
  const action = removing
    ? "Remove section"
    : item
      ? "Move item"
      : group
        ? "Apply changes"
        : "Add section";

  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (removing && group) {
      const next = sections.slice();
      const target = next[other]!;
      next[other] = {
        ...target,
        slots: [...target.slots, ...group.slots],
      };
      next.splice(from.section, 1);
      return change(next, { section: 0 });
    }
    if (item) {
      const to = { section: category, tile: index };
      return change(move(sections, from, to), to);
    }
    const clean = name.trim();
    if (!clean) return setProblem("Enter a section name.");
    if (choices.some((one) => one.name.toLowerCase() === clean.toLowerCase()))
      return setProblem(
        "Another section has that name. Choose a different name.",
      );
    const next = sections.filter((one) => one !== group);
    next.splice(index, 0, { slots: [], ...group, name: clean });
    change(next, { section: index });
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="short-landscape:max-w-[min(34rem,calc(100%-2rem))]"
      >
        <form
          onSubmit={submit}
          className="grid min-w-0 gap-4 short-landscape:grid-cols-2 short-landscape:gap-y-2"
        >
          <DialogHeader className="col-span-full">
            <DialogTitle className="text-xl [overflow-wrap:anywhere]">
              {title}
            </DialogTitle>
          </DialogHeader>
          {removing ? (
            <p className="col-span-full [overflow-wrap:anywhere]">
              {group!.slots.length
                ? `Items will move to ${sections[other]!.name}.`
                : "The section is empty."}
            </p>
          ) : (
            <>
              {item ? (
                <label className="grid min-w-0 grid-cols-1 content-start gap-1.5">
                  <span className="font-medium">Section</span>
                  <Select
                    value={String(category)}
                    onChange={(value) => {
                      const number = Number(value);
                      setCategory(number);
                      setIndex(
                        number === from.section
                          ? from.tile!
                          : visible(sections[number]!).length,
                      );
                    }}
                  >
                    {sections.map((section, i) => (
                      <option key={section.name} value={i}>
                        {section.name}
                      </option>
                    ))}
                  </Select>
                </label>
              ) : (
                <label className="grid min-w-0 grid-cols-1 content-start gap-1.5">
                  <span className="font-medium">Section name</span>
                  <Input
                    required
                    maxLength={300}
                    value={name}
                    aria-invalid={!!problem}
                    onChange={(e) => {
                      setName(e.target.value);
                      setProblem(undefined);
                    }}
                  />
                  {problem && (
                    <span role="alert" className="text-destructive">
                      {problem}
                    </span>
                  )}
                </label>
              )}
              <PositionSelect
                choices={choices}
                index={index}
                setIndex={setIndex}
              />
              {group && !item && sections.length > 1 && (
                <Button
                  variant="ghost"
                  className="col-span-full w-fit text-destructive"
                  type="button"
                  onClick={() => setRemoving(true)}
                >
                  Remove section
                </Button>
              )}
            </>
          )}
          <DialogFooter className="col-span-full short-landscape:flex-row short-landscape:justify-end short-landscape:py-2">
            <DialogClose render={<Button variant="outline" />}>
              Cancel
            </DialogClose>
            <Button
              type="submit"
              variant={removing ? "destructive" : "default"}
            >
              {action}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
