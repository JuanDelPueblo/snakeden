import { ProblemNote } from "@/web/components/notes.tsx";

export function SetupNote() {
  return (
    <ProblemNote title="Connect GitHub before installing apps">
      SnakeDen needs a private repository to save app settings.{" "}
      <a
        className="font-medium underline underline-offset-4"
        href="https://github.com/JuanDelPueblo/snakeden/blob/main/docs/setup.md#1-create-the-config-repo"
        target="_blank"
        rel="noopener noreferrer"
      >
        Open setup instructions<span className="sr-only"> in a new tab</span>
      </a>
    </ProblemNote>
  );
}
