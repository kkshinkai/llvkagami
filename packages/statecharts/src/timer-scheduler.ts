import { toDisposable, type IDisposable } from '@llvkagami/lifecycle';
import type { ITimerScheduler } from './types.js';

/**
 * Platform timer scheduler backed by `globalThis.setTimeout` and `globalThis.clearTimeout`.
 */
export class DefaultTimerScheduler implements ITimerScheduler {
  private static readonly _INSTANCE: DefaultTimerScheduler = new DefaultTimerScheduler();

  public static getInstance(): DefaultTimerScheduler {
    return DefaultTimerScheduler._INSTANCE;
  }

  public constructor() {}

  public schedule(delayMs: number, callback: () => void): IDisposable {
    const clampedDelay = delayMs > 0 ? delayMs : 0;
    let active = true;
    const handle = setTimeout(() => {
      if (!active) {
        return;
      }
      active = false;
      callback();
    }, clampedDelay);

    return toDisposable(() => {
      if (!active) {
        return;
      }
      active = false;
      clearTimeout(handle);
    });
  }
}

interface ScheduledVirtualTask {
  readonly id: number;
  readonly dueTimeMs: number;
  readonly callback: () => void;
  cancelled: boolean;
}

/**
 * Deterministic virtual-clock timer scheduler for unit and integration testing of delayed
 * statechart transitions without real wall-clock waits.
 */
export class VirtualTimerScheduler implements ITimerScheduler {
  private _nowMs: number;
  private _nextId: number;
  private readonly _tasks: ScheduledVirtualTask[];

  public constructor(initialTimeMs: number = 0) {
    this._nowMs = initialTimeMs;
    this._nextId = 1;
    this._tasks = [];
  }

  /**
   * Returns the current virtual clock time in milliseconds.
   */
  public getNow(): number {
    return this._nowMs;
  }

  /**
   * Returns the number of active (non-cancelled, unfired) timers currently queued.
   */
  public getPendingCount(): number {
    let count = 0;
    for (let i = 0; i < this._tasks.length; i++) {
      if (!this._tasks[i]!.cancelled) {
        count++;
      }
    }
    return count;
  }

  public schedule(delayMs: number, callback: () => void): IDisposable {
    const clampedDelay = delayMs > 0 ? delayMs : 0;
    const task: ScheduledVirtualTask = {
      id: this._nextId++,
      dueTimeMs: this._nowMs + clampedDelay,
      callback,
      cancelled: false,
    };
    this._tasks.push(task);
    this._tasks.sort((a, b) => {
      if (a.dueTimeMs !== b.dueTimeMs) {
        return a.dueTimeMs - b.dueTimeMs;
      }
      return a.id - b.id;
    });

    return toDisposable(() => {
      task.cancelled = true;
    });
  }

  /**
   * Advances the virtual clock by `deltaMs` milliseconds, firing all due timers in chronological
   * order (including new timers scheduled during callbacks whose due time falls within the target
   * timestamp).
   */
  public advanceBy(deltaMs: number): void {
    if (deltaMs < 0) {
      throw new RangeError(`Cannot advance VirtualTimerScheduler by negative delta: ${deltaMs}`);
    }
    const targetTimeMs = this._nowMs + deltaMs;
    this._runUntil(targetTimeMs);
    this._nowMs = targetTimeMs;
  }

  /**
   * Fires all pending timers in chronological order until the queue is empty or `maxTimers` is
   * exceeded.
   */
  public runAll(maxTimers: number = 10000): void {
    let executed = 0;
    while (true) {
      const nextTask = this._dequeueNextReady(Infinity);
      if (nextTask === undefined) {
        break;
      }
      if (++executed > maxTimers) {
        throw new Error(`VirtualTimerScheduler.runAll exceeded maxTimers (${maxTimers})`);
      }
      if (nextTask.dueTimeMs > this._nowMs) {
        this._nowMs = nextTask.dueTimeMs;
      }
      nextTask.callback();
    }
  }

  private _runUntil(targetTimeMs: number): void {
    while (true) {
      const nextTask = this._dequeueNextReady(targetTimeMs);
      if (nextTask === undefined) {
        break;
      }
      if (nextTask.dueTimeMs > this._nowMs) {
        this._nowMs = nextTask.dueTimeMs;
      }
      nextTask.callback();
    }
  }

  private _dequeueNextReady(maxDueTimeMs: number): ScheduledVirtualTask | undefined {
    while (this._tasks.length > 0) {
      const head = this._tasks[0]!;
      if (head.cancelled) {
        this._tasks.shift();
        continue;
      }
      if (head.dueTimeMs <= maxDueTimeMs) {
        this._tasks.shift();
        return head;
      }
      return undefined;
    }
    return undefined;
  }
}
