const now = (): number => performance.now();

/** A refill-at-a-rate counter: `take()` is false once the burst is spent, until it refills. */
export class Bucket {
  #tokens: number;
  #at = now();
  constructor(
    private readonly burst: number,
    private readonly perSecond: number,
  ) {
    this.#tokens = burst;
  }
  take(): boolean {
    const at = now();
    this.#tokens = Math.min(
      this.burst,
      this.#tokens + ((at - this.#at) / 1_000) * this.perSecond,
    );
    this.#at = at;
    if (this.#tokens < 1) return false;
    this.#tokens--;
    return true;
  }
}
