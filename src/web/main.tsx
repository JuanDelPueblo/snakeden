import { createRoot } from "react-dom/client";
import { App } from "@/web/app.tsx";
import { startLive } from "@/web/live.ts";
import { startAppBadge } from "@/web/pwa.ts";
import { applyTheme } from "@/web/theme.ts";

applyTheme();
startLive();
startAppBadge();
createRoot(document.getElementById("root")!).render(<App />);
