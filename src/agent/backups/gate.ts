/**
 * Lets many read or add to a repository at the same time, and one alone tidy it up. Restic has the same
 * rule, but it gives up instead of waiting.
 */
export class Gate {
  private users = 0;
  private isClosed = false;
  private readonly waiting: { alone: boolean; go: () => void }[] = [];

  async share<T>(work: () => Promise<T>): Promise<T> {
    await this.enter(false);
    try {
      return await work();
    } finally {
      this.users--;
      this.next();
    }
  }

  async alone<T>(work: () => Promise<T>): Promise<T> {
    await this.enter(true);
    try {
      return await work();
    } finally {
      this.isClosed = false;
      this.next();
    }
  }

  private async enter(alone: boolean): Promise<void> {
    // Whoever comes later waits behind those who wait already.
    if (this.waiting.length > 0 || !this.isFree(alone)) {
      await new Promise<void>((go) => this.waiting.push({ alone, go }));
      return;
    }
    this.take(alone);
  }

  private isFree(alone: boolean): boolean {
    return !this.isClosed && (!alone || this.users === 0);
  }

  private take(alone: boolean): void {
    if (alone) this.isClosed = true;
    else this.users++;
  }

  private next(): void {
    while (this.waiting[0] && this.isFree(this.waiting[0].alone)) {
      const { alone, go } = this.waiting.shift()!;
      this.take(alone);
      go();
    }
  }
}
