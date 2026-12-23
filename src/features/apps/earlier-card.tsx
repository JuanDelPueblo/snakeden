import { Undo2Icon } from "lucide-react";
import type { App, EarlierState } from "@/core/types.ts";
import { send } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { formatDate } from "@/web/format.ts";
import { useAppChange } from "./actions.ts";
import { readImage } from "./describe.ts";

const shownCount = 3;

const beforeWhat: Record<EarlierState["before"], string> = {
  update: "before an update",
  undo: "before going back",
  restore: "before its data came from a backup",
};

/** The moments that an app can go back to, with its data. */
export function EarlierCard({ app }: { app: App }) {
  const { disabled } = useAppChange(app);
  const { earlier = [], installed } = app;
  if (earlier.length === 0 || !installed) return null;

  function ask({ id, at }: EarlierState) {
    confirm({
      title: `Take ${app.name} back to ${formatDate(at)}?`,
      description: `The app gets its version and its data from then. Everything saved since then is gone from the app, but you can come back to now in the same way.`,
      action: "Go back",
      destructive: true,
      run: () => send("/api/apps/undo", { id: app.id, earlier: id, installed }),
    });
  }

  return (
    <SectionCard title="Earlier states" padded={false}>
      <ShowMore items={earlier} limit={shownCount} what="states">
        {(shown) => (
          <List>
            {shown.map((state) => (
              <ListRow
                key={state.id}
                title={formatDate(state.at)}
                detail={[versionOf(app, state), beforeWhat[state.before]]
                  .filter(Boolean)
                  .join(", ")}
                actions={
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={disabled}
                    focusableWhenDisabled
                    aria-label={`Go back to ${formatDate(state.at)}`}
                    onClick={() => ask(state)}
                  >
                    <Undo2Icon />
                    Go back
                  </Button>
                }
              />
            ))}
          </List>
        )}
      </ShowMore>
    </SectionCard>
  );
}

/** The version of the first part, which is the one that people know the app by. */
function versionOf({ services }: App, { images }: EarlierState) {
  const main = services[0]?.name;
  const image = images.find(({ service }) => service === main) ?? images[0];
  const { version } = readImage(image?.image ?? "");
  return version && `Version ${version}`;
}
