import { cn } from "cn";
import { useEffect, useReducer, useState } from "react";
import { useLive } from "@/web/live.ts";

const sizes = {
  sm: "size-6 rounded-md text-xs",
  md: "size-9 rounded-lg text-sm",
  lg: "size-12 rounded-xl text-lg",
};
const plates = {
  sm: "bg-foreground/75 p-0.5",
  md: "bg-foreground/75 p-1",
  lg: "bg-foreground/75 p-1.5",
};

const fallbackTones = [
  "bg-[oklch(0.215_0.026_155)]",
  "bg-[oklch(0.215_0.028_195)]",
  "bg-[oklch(0.215_0.028_245)]",
  "bg-[oklch(0.215_0.028_290)]",
  "bg-[oklch(0.215_0.026_340)]",
  "bg-[oklch(0.215_0.026_70)]",
];

function fallbackTone(name: string): string {
  let sum = 0;
  for (const char of name) sum += char.codePointAt(0)!;
  return fallbackTones[sum % fallbackTones.length]!;
}

/** The same plate for each, so that wide, small and round pictures all stand in one line. */
const frame =
  "grid size-12 shrink-0 place-items-center overflow-hidden rounded-xl bg-card ring-1 ring-inset ring-border/70";

/** What is known about each picture, by its address. "closed" is one whose site lets nobody look. */
const looks = new Map<string, "dark" | "fine" | "closed">();

/**
 * The picture of an app or bookmark. Without one, or when it doesn't load, its first letter. Many
 * pictures are black, so those on a dark card get a light plate.
 */
export function AppIcon({
  name,
  src,
  size = "md",
  framed = false,
  className,
}: {
  name: string;
  src?: string;
  size?: keyof typeof sizes;
  /** Puts it on a plate, where pictures stand below and next to each other. It has a size of its own then. */
  framed?: boolean;
  className?: string;
}) {
  const [broken, setBroken] = useState<string>();
  const connected = useLive("connected");
  // Without a network, every picture fails. It is worth another try once there is one.
  useEffect(() => {
    if (connected) setBroken(undefined);
  }, [connected]);
  const [, draw] = useReducer((count: number) => count + 1, 0);
  const box = framed ? "size-8" : cn("shrink-0", sizes[size], className);
  if (src && src !== broken) {
    const look = looks.get(src);
    const isClosed = look === "closed";
    const picture = (
      <img
        key={isClosed ? "closed" : "open"}
        src={src}
        alt=""
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        // Without this, the browser shows the picture but keeps its colours to itself.
        crossOrigin={isClosed ? undefined : "anonymous"}
        onLoad={(event) => {
          if (looks.has(src)) return;
          looks.set(src, isDark(event.currentTarget) ? "dark" : "fine");
          draw();
        }}
        onError={() => {
          if (isClosed) {
            looks.delete(src);
            setBroken(src);
          } else {
            looks.set(src, "closed");
            draw();
          }
        }}
        className={cn(
          "object-contain",
          look === "dark" && !framed && plates[size],
          // A thin light edge has to do where nobody can tell.
          isClosed && "[filter:drop-shadow(0_0_1px_rgb(255_255_255/0.45))]",
          box,
        )}
      />
    );
    if (!framed) return picture;
    return (
      <span
        className={cn(frame, look === "dark" && "bg-foreground/75", className)}
      >
        {picture}
      </span>
    );
  }
  return (
    <span
      aria-hidden
      data-initial={[...name.trim()][0]?.toUpperCase() ?? "?"}
      className={cn(
        framed
          ? cn(frame, "text-base", className)
          : cn(box, "ring-1 ring-inset ring-border/70"),
        "grid place-items-center font-semibold text-foreground/90 before:content-[attr(data-initial)]",
        fallbackTone(name),
      )}
    />
  );
}

/** Whether most of a picture has too little contrast to be seen on a dark card. */
function isDark(image: HTMLImageElement): boolean {
  const side = 24;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = side;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return false;
  context.drawImage(image, 0, 0, side, side);
  const { data } = context.getImageData(0, 0, side, side);
  const light = (value = 0) => (value / 255) ** 2.2;
  let visible = 0;
  let dark = 0;
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3]!;
    visible += alpha;
    const luminance =
      0.2126 * light(data[i]) +
      0.7152 * light(data[i + 1]) +
      0.0722 * light(data[i + 2]);
    // Three to one, the least contrast for a picture, against the colour of a card.
    if (luminance < 0.13) dark += alpha;
  }
  return dark > visible * 0.6;
}
