import { navigate } from "wouter/use-browser-location";
import { toast } from "@/web/components/ui/toast.tsx";

/** Whether an address belongs to the pretend homelab. */
const isMadeUp = ({ hostname, pathname }: URL) =>
  /(^|\.)example\.com$/.test(hostname) || /^\/example\//.test(pathname);

const tell = ({ hostname }: URL) =>
  toast.add({
    title: "Nothing opens in the demo",
    description: `${hostname} is made up.`,
  });

/** What a browser does by itself, except in a frame that allows no forms. */
function submit(event: MouseEvent) {
  const button = (event.target as Element).closest?.("button");
  if (event.defaultPrevented || button?.type !== "submit") return;
  const { form } = button;
  if (!form || button.disabled) return;
  event.preventDefault();
  if (!form.noValidate && !form.reportValidity()) return;
  form.dispatchEvent(
    new SubmitEvent("submit", {
      ...{ bubbles: true, cancelable: true, submitter: button },
    }),
  );
}

/** Keeps whoever taps a link or sends a form in the demo. Returns what ends that. */
export function keepInside(): () => void {
  function onClick(event: MouseEvent) {
    const link = (event.target as Element).closest?.("a[href]");
    const href = link?.getAttribute("href") ?? "";
    if (event.defaultPrevented || href.startsWith("#")) return;
    if (href.startsWith("/")) {
      // For example with Ctrl. A new tab would have none of this.
      event.preventDefault();
      return navigate(href);
    }
    const url = URL.parse(href);
    if (!url || !isMadeUp(url)) return;
    event.preventDefault();
    tell(url);
  }
  const { open } = window;
  window.open = (address, ...rest) => {
    const url = new URL(String(address));
    if (!isMadeUp(url)) return open(address, ...rest);
    tell(url);
    return null;
  };
  addEventListener("click", onClick);
  addEventListener("click", submit);
  return () => {
    removeEventListener("click", submit);
    removeEventListener("click", onClick);
    window.open = open;
  };
}
