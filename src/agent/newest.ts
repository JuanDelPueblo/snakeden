/**
 * Keeps the newest answer of several that are asked for at the same time. One that began earlier can come
 * later, and must not replace what is known by then.
 */
export class Newest<T> {
  /** Undefined until the first answer. */
  value: T | undefined;
  private asked = 0;
  private kept = 0;

  /** Call this before asking, and the result with the answer. It says whether the answer is kept. */
  begin(): (value: T) => boolean {
    const number = ++this.asked;
    return (value) => {
      if (number < this.kept) return false;
      this.kept = number;
      this.value = value;
      return true;
    };
  }
}
