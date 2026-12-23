import { type AppFiles, TestRepo } from "./test-machine.ts";

/** The repo of a project whose image is built on a machine. */
export class Project {
  private readonly repo: TestRepo;
  folder: string;

  constructor(folder: string) {
    this.folder = folder;
    this.repo = new TestRepo(folder);
  }

  save(files: AppFiles, tag?: string): void {
    for (const [path, text] of Object.entries(files)) {
      this.repo.write(path, text);
    }
    this.repo.commit();
    if (tag) this.git("tag", tag);
  }

  git(...command: string[]): string {
    return this.repo.git(...command);
  }

  head(): string {
    return this.git("rev-parse", "HEAD");
  }
}
