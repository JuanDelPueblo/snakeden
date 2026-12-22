import type { ReactNode } from "react";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/web/components/ui/sheet.tsx";
import { useIsPhone } from "@/web/use-is-phone.ts";

/** Details next to what the person was looking at. On phones it comes up from the bottom. */
export function SidePanel({
  open,
  onOpenChange,
  title,
  description,
  footer,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  /** Buttons that stay in view. */
  footer?: ReactNode;
  children: ReactNode;
}) {
  const isPhone = useIsPhone();
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side={isPhone ? "bottom" : "right"}
        className="gap-0 data-[side=bottom]:max-h-[88dvh] data-[side=bottom]:rounded-t-2xl data-[side=right]:w-full data-[side=right]:sm:max-w-md"
      >
        <SheetHeader className="border-b pr-14">
          <SheetTitle className="text-lg font-semibold [overflow-wrap:anywhere]">
            {title}
          </SheetTitle>
          {description && <SheetDescription>{description}</SheetDescription>}
        </SheetHeader>
        <div className="min-h-0 grow overflow-y-auto overscroll-contain p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
          {children}
        </div>
        {footer && (
          <SheetFooter className="flex-row flex-wrap justify-end border-t pb-[max(1rem,env(safe-area-inset-bottom))]">
            {footer}
          </SheetFooter>
        )}
      </SheetContent>
    </Sheet>
  );
}
