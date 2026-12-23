import { navigate } from "wouter/use-browser-location";
import { toast } from "@/web/components/ui/toast.tsx";

/** Whether an address belongs to the pretend homelab. */
const isMadeUp = ({ hostname, pathname }: URL) =>
  /(^|\.)example\.com$/.test(hostname) || /^\/example\//.test(pathname);

const tell = () =>
  toast.add({
    title: "Nothing opens in the demo",
    description: "This address is made up.",
  });

/** Keeps whoever taps a link in the demo. Returns what ends that. */
export function keepLinksInside(): () => void {
  function onClick(event: MouseEvent) {
    const link = (event.target as Element).closest?.("a[href]");
    const href = link?.getAttribute("href") ?? "";
    if (event.defaultPrevented || href.startsWith("#")) return;
    if (href.startsWith("/")) {
      // For example with Ctrl. A new tab would have none of this.
      event.preventDefault();
      return navigate(href);
    }
    if (!URL.canParse(href) || !isMadeUp(new URL(href))) return;
    event.preventDefault();
    tell();
  }
  const { open } = window;
  window.open = (address, ...rest) => {
    if (!isMadeUp(new URL(String(address)))) return open(address, ...rest);
    tell();
    return null;
  };
  addEventListener("click", onClick);
  return () => {
    removeEventListener("click", onClick);
    window.open = open;
  };
}
