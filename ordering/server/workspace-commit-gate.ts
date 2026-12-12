/** Prevents stale workspace snapshots from overwriting a newer SQLite commit. */
export class WorkspaceCommitGate {
  #held = false;

  tryAcquire(): (() => void) | null {
    if (this.#held) return null;
    this.#held = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#held = false;
    };
  }
}
