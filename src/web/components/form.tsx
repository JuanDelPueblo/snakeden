import { cn } from "cn";
import { ChevronDownIcon, type LucideIcon } from "lucide-react";
import { type ComponentProps, type ReactNode, useId } from "react";
import { ProblemNote } from "@/web/components/notes.tsx";
import { Switch } from "@/web/components/ui/switch.tsx";

/** One of a few ways to go on, as a card with a radio button inside. */
export function OptionCard<T extends string>({
  value,
  chosen,
  title,
  detail,
  icon: Icon,
  group,
  disabled = false,
  onChoose,
}: {
  value: T;
  chosen: T | undefined;
  title: string;
  detail: string;
  icon: LucideIcon;
  /** The same for all that belong together. */
  group: string;
  disabled?: boolean;
  onChoose: (value: T) => void;
}) {
  return (
    <label
      className={cn(
        "flex min-h-14 cursor-pointer items-center gap-3 rounded-xl border px-3 py-2.5 transition-colors has-checked:border-primary/70 has-checked:bg-accent/70 has-focus-visible:ring-3 has-focus-visible:ring-ring/50 @lg:flex-col @lg:items-start @lg:gap-2",
        disabled ? "cursor-default opacity-60" : "hover:bg-hover",
        "forced-colors:has-checked:outline-2",
      )}
    >
      <input
        type="radio"
        name={group}
        className="sr-only"
        checked={chosen === value}
        disabled={disabled}
        onChange={() => onChoose(value)}
      />
      <Icon aria-hidden className="size-5 shrink-0 text-muted-foreground" />
      <span className="min-w-0">
        <span className="block font-medium">{title}</span>
        <span className="block text-muted-foreground">{detail}</span>
      </span>
    </label>
  );
}

/** A label, whatever `children` makes with these properties, and a hint or a problem below. */
export function Field({
  label,
  hint,
  problem,
  children,
}: {
  label: string;
  hint?: ReactNode;
  problem?: string;
  children: (props: {
    id: string;
    "aria-describedby"?: string;
    "aria-invalid"?: true;
  }) => ReactNode;
}) {
  const id = useId();
  const about = `${id}-about`;
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block font-medium">
        {label}
      </label>
      {children({
        id,
        ...((hint || problem) && { "aria-describedby": about }),
        ...(problem && { "aria-invalid": true }),
      })}
      {(problem || hint) && (
        <p
          id={about}
          role={problem ? "alert" : undefined}
          className={cn(
            "mt-1.5",
            problem ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {problem ?? hint}
        </p>
      )}
    </div>
  );
}

/** The browser's own list, because a phone shows a long one better than a page can. */
export function Select({
  value,
  onChange,
  ...props
}: Omit<ComponentProps<"select">, "className" | "onChange"> & {
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="relative">
      <select
        {...props}
        value={value}
        onChange={({ target }) => onChange(target.value)}
        className={cn(
          "h-8 w-full min-w-0 appearance-none truncate rounded-lg border border-input/80 bg-card py-1 pr-8 pl-2.5 text-base outline-none pointer-coarse:h-11 md:text-sm",
          "focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:bg-surface-sunken disabled:opacity-60 aria-invalid:border-destructive",
        )}
      />
      <ChevronDownIcon
        aria-hidden
        className="pointer-events-none absolute inset-y-0 right-2.5 my-auto size-4 text-muted-foreground"
      />
    </div>
  );
}

/** A setting that is on or off, with its label on the left. */
export function SwitchField({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <p id={id} className="font-medium">
          {label}
        </p>
        {hint && (
          <p id={`${id}-about`} className="text-muted-foreground">
            {hint}
          </p>
        )}
      </div>
      <Switch
        aria-labelledby={id}
        {...(hint && { "aria-describedby": `${id}-about` })}
        checked={checked}
        onCheckedChange={onChange}
        className="mt-0.5"
      />
    </div>
  );
}

/** What went wrong when a form was sent. */
export const FormProblem = ({ problem }: { problem: string | undefined }) =>
  problem && (
    <div role="alert">
      <ProblemNote>{problem}</ProblemNote>
    </div>
  );
