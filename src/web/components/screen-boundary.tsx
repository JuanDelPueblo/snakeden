import { TriangleAlertIcon } from "lucide-react";
import { Component, type ReactNode } from "react";
import { Link } from "wouter";
import { EmptyState } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";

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
      <>
        <PageHeader title="Something unexpected went wrong" />
        <div role="alert">
          <EmptyState
            icon={<TriangleAlertIcon />}
            title="Couldn't open this page"
            action={
              <div className="flex flex-wrap justify-center gap-2">
                <Button onClick={() => location.reload()}>Reload page</Button>
                <Link
                  href="/"
                  className={buttonVariants({ variant: "outline" })}
                >
                  Go to Home
                </Link>
              </div>
            }
          />
        </div>
      </>
    );
  }
}
