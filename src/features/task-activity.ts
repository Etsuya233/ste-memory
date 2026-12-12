import type { MemorySpaceId } from "./memory/index.ts";

/** 每个串行队列各持有一份。只报告当前执行的空间，不包含排队和被阻塞的任务。 */
export class TaskActivity {
  #spaceId: MemorySpaceId | null = null;
  readonly #listeners = new Set<() => void>();

  getSpaceId = () => this.#spaceId;

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  set(spaceId: MemorySpaceId | null) {
    if (this.#spaceId === spaceId) {
      return;
    }
    this.#spaceId = spaceId;
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
