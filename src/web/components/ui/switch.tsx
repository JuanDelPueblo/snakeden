import { Switch as SwitchPrimitive } from "@base-ui/react/switch";
import { cn } from "cn";

function Switch({ className, ...props }: SwitchPrimitive.Root.Props) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        // The invisible edge makes it large enough for a finger.
        "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full bg-input p-0.5 transition-colors outline-none after:absolute after:-inset-3 focus-visible:ring-3 focus-visible:ring-ring/50 data-checked:bg-primary data-disabled:cursor-default data-disabled:opacity-50 forced-colors:border forced-colors:p-px",
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className="size-4 rounded-full bg-background shadow-sm transition-transform data-checked:translate-x-4 dark:data-unchecked:bg-foreground forced-colors:bg-[CanvasText]!"
      />
    </SwitchPrimitive.Root>
  );
}

export { Switch };
