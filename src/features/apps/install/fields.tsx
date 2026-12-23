import { cn } from "cn";
import {
  ChevronDownIcon,
  EyeIcon,
  EyeOffIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { type ComponentProps, type ReactNode, useId, useState } from "react";
import { Button } from "@/web/components/ui/button.tsx";
import { Input } from "@/web/components/ui/input.tsx";
import { Textarea } from "@/web/components/ui/textarea.tsx";
import type { Question } from "./shared.ts";

type About = {
  label: string;
  hint?: ReactNode;
  /** What is wrong with it, in a sentence. */
  mistake?: string;
  optional?: boolean;
};

/** What a control needs so that a screen reader says its label, its hint and its mistake. */
type ControlProps = Pick<
  ComponentProps<"input">,
  "id" | "aria-invalid" | "aria-describedby"
>;

/** A label, a control, and below it what to know about it or what is wrong with it. */
function Field({
  label,
  hint,
  mistake,
  optional,
  children,
}: About & { children: (props: ControlProps) => ReactNode }) {
  const id = useId();
  const describedBy = [hint && `${id}-hint`, mistake && `${id}-mistake`]
    .filter(Boolean)
    .join(" ");
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={id} className="font-medium [overflow-wrap:anywhere]">
        {label}
        {optional && (
          <span className="font-normal text-muted-foreground"> (optional)</span>
        )}
      </label>
      {children({
        id,
        "aria-invalid": mistake !== undefined || undefined,
        "aria-describedby": describedBy || undefined,
      })}
      {mistake && <MistakeText id={`${id}-mistake`}>{mistake}</MistakeText>}
      {hint && (
        <p
          id={`${id}-hint`}
          className="text-[0.8125rem] text-muted-foreground [overflow-wrap:anywhere]"
        >
          {hint}
        </p>
      )}
    </div>
  );
}

export function MistakeText({
  id,
  children,
}: {
  id?: string;
  children: ReactNode;
}) {
  return (
    <p id={id} className="flex items-start gap-1.5 text-destructive">
      <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </p>
  );
}

type Control = About & {
  value: string;
  onChange: (value: string) => void;
};

/** Phones neither correct nor remember what is typed here, because names and folders aren't words. */
const asTyped = {
  autoComplete: "off",
  autoCapitalize: "none",
  autoCorrect: "off",
  spellCheck: false,
} as const;

export function TextField({
  value,
  onChange,
  inputMode,
  maxLength,
  placeholder,
  ...about
}: Control &
  Pick<ComponentProps<"input">, "inputMode" | "maxLength" | "placeholder">) {
  return (
    <Field {...about}>
      {(props) => (
        <Input
          {...asTyped}
          {...props}
          inputMode={inputMode}
          maxLength={maxLength}
          placeholder={placeholder}
          value={value}
          onChange={({ target }) => onChange(target.value)}
        />
      )}
    </Field>
  );
}

export function PasswordField({ value, onChange, ...about }: Control) {
  const [shown, setShown] = useState(false);
  const Icon = shown ? EyeOffIcon : EyeIcon;
  return (
    <Field {...about}>
      {(props) => (
        <div className="flex flex-wrap gap-2">
          <Input
            {...asTyped}
            {...props}
            // With "off", browsers fill in the password of the den.
            autoComplete="new-password"
            type={shown ? "text" : "password"}
            // The whole of a made up one has to fit.
            className="grow basis-56"
            value={value}
            onChange={({ target }) => onChange(target.value)}
          />
          <Button
            variant="outline"
            size="icon"
            aria-label={`${shown ? "Hide" : "Show"} ${about.label}`}
            onClick={() => setShown(!shown)}
          >
            <Icon />
          </Button>
          <Button
            variant="outline"
            aria-label={`Make one up for ${about.label}`}
            onClick={() => {
              onChange(makePassword());
              // Whoever hasn't chosen it has to see it once.
              setShown(true);
            }}
          >
            Make one up
          </Button>
        </div>
      )}
    </Field>
  );
}

/** The browser's own list, because a phone shows a long one better than a page can. */
export function SelectField({
  value,
  onChange,
  options,
  ...about
}: Control & { options: { value: string; label: string }[] }) {
  return (
    <Field {...about}>
      {(props) => (
        <div className="relative">
          <select
            {...props}
            value={value}
            onChange={({ target }) => onChange(target.value)}
            className={cn(
              "h-8 w-full min-w-0 appearance-none truncate rounded-lg border border-input bg-card py-1 pr-8 pl-2.5 text-base outline-none pointer-coarse:h-11 md:text-sm",
              "focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50 aria-invalid:border-destructive",
            )}
          >
            {options.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <ChevronDownIcon
            aria-hidden
            className="pointer-events-none absolute inset-y-0 right-2.5 my-auto size-4 text-muted-foreground"
          />
        </div>
      )}
    </Field>
  );
}

const letters = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

/** Easy to copy, and too long to guess. */
function makePassword(): string {
  const bytes = crypto.getRandomValues(new Uint32Array(20));
  return Array.from(bytes, (one) => letters[one % letters.length]).join("");
}

/** One question of a template, or something that a Compose file leaves open. */
export function QuestionField({
  question: { kind, label, hint, optional, canBeEmpty, example, options = [] },
  pool,
  ...control
}: {
  question: Question;
  /** One of the machine, for an example. */
  pool: string;
} & Pick<Control, "value" | "onChange" | "mistake">) {
  const about = {
    ...{ label, hint, optional: optional || canBeEmpty },
    ...control,
  };
  switch (kind) {
    case "password":
      return <PasswordField {...about} />;
    case "choice":
      return (
        <SelectField
          {...about}
          options={
            optional ? [{ value: "", label: "None" }, ...options] : options
          }
        />
      );
    case "folder":
      return (
        <TextField
          {...about}
          hint={
            optional
              ? hint
              : `${hint ? `${hint} ` : ""}Leave it empty to keep the files with the app's own data.`
          }
          placeholder={`/mnt/${pool}/${example ?? "files"}`}
        />
      );
    case "file":
      return (
        <Field {...about}>
          {(props) => (
            <Textarea
              {...asTyped}
              {...props}
              rows={6}
              value={control.value}
              onChange={({ target }) => control.onChange(target.value)}
              className="max-h-96 font-mono text-base md:text-xs"
            />
          )}
        </Field>
      );
    case "text":
      return <TextField {...about} />;
  }
}
