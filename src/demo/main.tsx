/**
 * The whole app in one page without a server, for people who want to try it. `scripts/build-demo.ts` builds
 * it, and nothing else imports it.
 */
// These two come first, because everything after them uses what they put in place.
import "./platform/bun.ts";
import { startOver } from "./page.ts";
import { createRoot } from "react-dom/client";
import { App } from "@/web/app.tsx";
import { endSession, readDen, startLive, subscribe } from "@/web/live.ts";
import { applyTheme } from "@/web/theme.ts";
import { DemoBar } from "./bar.tsx";
import { startDemoDen } from "./den.ts";
import { keepLinksInside } from "./links.ts";

declare const startDemo: () => void;

/** A page that was open before asks for things at once, and everything in the pretend homelab answers soon. */
const untilReady = () =>
  new Promise<void>((resolve) => {
    const done = () => {
      leave();
      resolve();
    };
    const leave = subscribe(() => {
      const { connections = [] } = readDen();
      const isWaiting = connections.some(({ answeredAt }) => !answeredAt);
      if (connections.length > 0 && !isWaiting) done();
    });
    setTimeout(done, 5000);
  });

async function run() {
  applyTheme();
  const leaveLinks = keepLinksInside();
  const app = createRoot(document.getElementById("root")!);
  const bar = createRoot(document.getElementById("demo")!);
  const { trouble, stop } = await startDemoDen();
  startLive();
  await untilReady();
  app.render(<App />);
  bar.render(<DemoBar trouble={trouble} />);

  addEventListener(
    startOver,
    () => {
      endSession();
      leaveLinks();
      app.unmount();
      bar.unmount();
      void stop();
      history.replaceState(null, "", "/");
      startDemo();
    },
    { once: true },
  );
}

void run();
