import { Component, type ReactNode } from "react";
import { EmptyState } from "@/web/components/notes.tsx";
import { Button } from "@/web/components/ui/button.tsx";

/** Keeps the navigation usable when a screen breaks or its code can't be loaded. */
export class ScreenBoundary extends Component<
  { children: ReactNode },
  { failedAt?: string }
> {
  override state: { failedAt?: string } = {};

  static getDerivedStateFromError() {
    return { failedAt: location.pathname };
  }

  override componentDidMount() {
    addEventListener("pushState", this.recover);
    addEventListener("popstate", this.recover);
  }

  override componentWillUnmount() {
    removeEventListener("pushState", this.recover);
    removeEventListener("popstate", this.recover);
  }

  /** Another page may well work. */
  private recover = () => {
    const { failedAt } = this.state;
    if (failedAt && failedAt !== location.pathname)
      this.setState({ failedAt: undefined });
  };

  override render() {
    if (!this.state.failedAt) return this.props.children;
    return (
      <div role="alert">
        <EmptyState
          title="Couldn't open this page"
          action={
            <Button onClick={() => location.reload()}>Reload page</Button>
          }
        />
      </div>
    );
  }
}
