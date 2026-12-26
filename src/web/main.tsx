import { createRoot } from "react-dom/client";
import { App } from "@/web/app.tsx";
import { startLive } from "@/web/live.ts";
import { startAppBadge } from "@/web/pwa.ts";

startLive();
startAppBadge();
createRoot(document.getElementById("root")!).render(<App />);
