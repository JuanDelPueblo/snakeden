import { createRoot } from "react-dom/client";
import { App } from "@/web/app.tsx";
import { startLive } from "@/web/live.ts";
import { startAppBadge, startServiceWorker } from "@/web/pwa.ts";
import { applyTheme } from "@/web/theme.ts";

applyTheme();
startLive();
startServiceWorker();
startAppBadge();
createRoot(document.getElementById("root")!).render(<App />);
