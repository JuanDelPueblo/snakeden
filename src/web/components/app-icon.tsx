import { cn } from "cn";
import { useState } from "react";

const sizes = {
  sm: "size-6 rounded-md text-xs",
  md: "size-9 rounded-lg text-sm",
  lg: "size-12 rounded-xl text-lg",
};

/** The picture of an app or bookmark. Without one, or when it doesn't load, its first letter. */
export function AppIcon({
  name,
  src,
  size = "md",
  className,
}: {
  name: string;
  src?: string;
  size?: keyof typeof sizes;
  className?: string;
}) {
  const [broken, setBroken] = useState<string>();
  const box = cn("shrink-0", sizes[size], className);
  if (src && src !== broken) {
    return (
      <img
        src={src}
        alt=""
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setBroken(src)}
        className={cn(
          box,
          // Many pictures are black. This thin light edge keeps them visible in the dark.
          "object-contain dark:[filter:drop-shadow(0_0_1px_rgb(255_255_255/0.7))]",
        )}
      />
    );
  }
  return (
    <span
      aria-hidden
      className={cn(
        box,
        "grid place-items-center bg-accent font-semibold text-accent-foreground",
      )}
    >
      {[...name.trim()][0]?.toUpperCase() ?? "?"}
    </span>
  );
}
