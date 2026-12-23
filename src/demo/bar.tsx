import {
  ChevronDownIcon,
  CircleXIcon,
  PlugZapIcon,
  RotateCcwIcon,
  UnplugIcon,
} from "lucide-react";
import type { Trouble } from "@/drivers/sample/trouble.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { useDen, useLive } from "@/web/live.ts";
import { password } from "./den.ts";
import { startOver } from "./page.ts";

/** One line above the app, for what nobody can do in the app itself. */
export function DemoBar({ trouble }: { trouble: Trouble }) {
  const isOut = useLive("session") === "out";
  const machine = useDen("machines")?.find(
    ({ id }) => id === trouble.machine.id,
  );
  const { name } = trouble.machine;
  return (
    <aside aria-label="Demo" className="demo-bar">
      <p>
        {isOut ? (
          <>
            Demo password: <strong>{password}</strong>
          </>
        ) : (
          "Demo with a made-up homelab"
        )}
      </p>
      <DropdownMenu>
        <DropdownMenuTrigger>
          Try more
          <ChevronDownIcon aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-auto min-w-56">
          {machine?.online === false ? (
            <DropdownMenuItem onClick={trouble.bringBack}>
              <PlugZapIcon />
              Bring {name} back
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem disabled={!machine} onClick={trouble.takeOffline}>
              <UnplugIcon />
              Take {name} offline
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            onClick={() => {
              trouble.failNextUpdate();
              toast.add({
                title: "The next update fails",
                description: "Update an app that runs, such as Jellyfin.",
              });
            }}
          >
            <CircleXIcon />
            Let the next update fail
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => dispatchEvent(new Event(startOver))}>
            <RotateCcwIcon />
            Start over
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </aside>
  );
}
