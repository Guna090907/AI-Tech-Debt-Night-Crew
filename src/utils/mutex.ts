/**
 * Simple FIFO async mutex to prevent concurrent conflicting code modifications
 * against the same repository or workspace directory.
 */
export class AsyncMutex {
  private locked = false;
  private readonly waiters: Array<() => void> = [];

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (!this.locked) {
      this.locked = true;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) {
      next();
    } else {
      this.locked = false;
    }
  }
}

const repoLocks = new Map<string, AsyncMutex>();

export function getRepoMutex(repoPath: string): AsyncMutex {
  const key = repoPath.replace(/\\/g, "/").toLowerCase();
  let mutex = repoLocks.get(key);
  if (!mutex) {
    mutex = new AsyncMutex();
    repoLocks.set(key, mutex);
  }
  return mutex;
}
