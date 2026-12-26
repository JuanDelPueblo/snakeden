import { bytesToHex } from "@noble/hashes/utils.js";
import { type SubmitEvent, useState } from "react";
import { whyTooClose } from "@/core/below-den.ts";
import {
  addressProblem,
  linkGroup,
  maxAddress,
  maxLinkName,
} from "@/core/home-links.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { Field, Select } from "@/web/components/form.tsx";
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
import { useDen } from "@/web/live.ts";
import { useCloseOnBack } from "@/web/navigation.ts";
import {
  type Place,
  type Section,
  placeLink,
  removeLink,
  visible,
} from "./layout.ts";
import { PositionSelect } from "./position-dialog.tsx";

export function LinkDialog({
  sections,
  from,
  change,
  close,
}: {
  sections: Section[];
  from?: Place;
  change: (next: Section[], focus: Place) => void;
  close: () => void;
}) {
  const dens = useDen("dens");
  const item = from && visible(sections[from.section]!)[from.tile!];
  const groups = sections.map(({ name }) => name);
  const links = groups.findIndex(
    (name) => name.toLowerCase() === linkGroup.toLowerCase(),
  );
  if (links === -1 && groups.length < 100) groups.push(linkGroup);
  const initial = from?.section ?? (links === -1 ? groups.length - 1 : links);
  const choices = (at: number) => {
    const group = sections[at];
    return group ? visible(group).filter(({ id }) => id !== item?.id) : [];
  };
  const [section, setSection] = useState(initial);
  const [index, setIndex] = useState(from?.tile ?? choices(initial).length);
  const [name, setName] = useState(item?.name ?? "");
  const [url, setUrl] = useState(item?.url ?? "");
  const [problem, setProblem] = useState<{ name?: string; url?: string }>({});
  useCloseOnBack(true, close);

  function submit(event: SubmitEvent) {
    event.preventDefault();
    const address = url.trim();
    const invalid =
      addressProblem(address) ??
      (dens && whyTooClose(dens, [new URL(address).hostname]));
    if (!name.trim() || invalid) {
      setProblem({
        name: name.trim() ? undefined : "Enter a name.",
        url: invalid,
      });
      return;
    }
    const id =
      item?.linkId ?? bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
    const to = { section, tile: index };
    change(
      placeLink(sections, { id, name: name.trim(), url: address }, to),
      to,
    );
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
          noValidate
          onSubmit={submit}
          className="grid min-w-0 grid-cols-1 gap-4 short-landscape:grid-cols-2 short-landscape:gap-y-2"
        >
          <DialogHeader className="col-span-full">
            <DialogTitle className="text-xl">
              {item ? "Edit link" : "Add link"}
            </DialogTitle>
          </DialogHeader>
          <Field label="Name" problem={problem.name}>
            {(props) => (
              <Input
                {...props}
                required
                maxLength={maxLinkName}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setProblem({ url: problem.url });
                }}
              />
            )}
          </Field>
          <Field label="Address" problem={problem.url}>
            {(props) => (
              <Input
                {...props}
                type="url"
                required
                maxLength={maxAddress}
                placeholder="https://router.example.com"
                autoCapitalize="none"
                spellCheck={false}
                value={url}
                onChange={(e) => {
                  setUrl(e.target.value);
                  setProblem({ name: problem.name });
                }}
              />
            )}
          </Field>
          <label className="grid min-w-0 grid-cols-1 content-start gap-1.5">
            <span className="font-medium">Section</span>
            <Select
              value={String(section)}
              onChange={(value) => {
                const next = Number(value);
                setSection(next);
                setIndex(
                  next === from?.section ? from.tile! : choices(next).length,
                );
              }}
            >
              {groups.map((label, i) => (
                <option key={i} value={i}>
                  {label}
                </option>
              ))}
            </Select>
          </label>
          <PositionSelect
            choices={choices(section)}
            index={index}
            setIndex={setIndex}
          />
          {item && from && (
            <Button
              type="button"
              variant="ghost"
              className="col-span-full w-fit text-destructive"
              onClick={() =>
                confirm({
                  title: `Remove ${item.name} from Home?`,
                  action: "Remove link",
                  destructive: true,
                  run: async () =>
                    change(removeLink(sections, item.id), {
                      section: from.section,
                    }),
                })
              }
            >
              Remove link
            </Button>
          )}
          <DialogFooter className="col-span-full short-landscape:flex-row short-landscape:justify-end short-landscape:py-2">
            <DialogClose render={<Button variant="outline" />}>
              Cancel
            </DialogClose>
            <Button type="submit">{item ? "Apply changes" : "Add link"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
