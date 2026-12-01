import { describe, expect, it, vi } from 'vitest';
import {
  AbstractDisposable,
  combinedDisposable,
  DisposableStore,
  dispose,
  disposeIfDisposable,
  disposeOnReturn,
  isDisposable,
  toDisposable,
} from '../src/index.js';
import type { IDisposable } from '../src/index.js';

describe('isDisposable', () => {
  it('returns true only for objects with a zero-argument dispose method', () => {
    expect(isDisposable({ dispose() {} })).toBe(true);
    expect(isDisposable(AbstractDisposable.None)).toBe(true);
    expect(isDisposable(new DisposableStore())).toBe(true);

    expect(isDisposable(null)).toBe(false);
    expect(isDisposable(undefined)).toBe(false);
    expect(isDisposable(42)).toBe(false);
    expect(isDisposable('dispose')).toBe(false);
    expect(isDisposable({})).toBe(false);
    expect(isDisposable({ dispose: 123 })).toBe(false);
    expect(isDisposable({ dispose(_arg: number) {} })).toBe(false);
  });
});

describe('toDisposable', () => {
  it('calls the cleanup function at most once', () => {
    const cleanup = vi.fn();
    const disposable = toDisposable(cleanup);

    disposable.dispose();
    disposable.dispose();

    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('throws when invoked with an unbound object context', () => {
    const disposable = toDisposable(() => {});
    const wrongContext = { dispose: disposable.dispose };

    expect(() => wrongContext.dispose()).toThrow(/Unbound disposable context/);
  });
});

describe('dispose', () => {
  it('disposes a single disposable and returns it', () => {
    const cleanup = vi.fn();
    const d = toDisposable(cleanup);

    expect(dispose(d)).toBe(d);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('handles undefined safely', () => {
    expect(dispose(undefined)).toBeUndefined();
  });

  it('disposes an array and returns an empty array', () => {
    const order: number[] = [];
    const items = [toDisposable(() => order.push(1)), toDisposable(() => order.push(2))];

    const result = dispose(items);

    expect(result).toEqual([]);
    expect(order).toEqual([1, 2]);
  });

  it('disposes an iterable and returns it', () => {
    const order: number[] = [];
    const set = new Set<IDisposable>([
      toDisposable(() => order.push(1)),
      toDisposable(() => order.push(2)),
    ]);

    const result = dispose(set);

    expect(result).toBe(set);
    expect(order).toEqual([1, 2]);
  });

  it('disposes remaining items and rethrows a single error', () => {
    const error = new Error('boom');
    const second = vi.fn();

    expect(() =>
      dispose([
        toDisposable(() => {
          throw error;
        }),
        toDisposable(second),
      ])
    ).toThrow(error);

    expect(second).toHaveBeenCalledTimes(1);
  });

  it('disposes remaining items and throws AggregateError on multiple errors', () => {
    const first = new Error('first');
    const second = new Error('second');
    const third = vi.fn();

    let caught: unknown;
    try {
      dispose([
        toDisposable(() => {
          throw first;
        }),
        toDisposable(third),
        toDisposable(() => {
          throw second;
        }),
      ]);
    } catch (e) {
      caught = e;
    }

    expect(third).toHaveBeenCalledTimes(1);
    expect(caught).toBeInstanceOf(AggregateError);
    expect((caught as AggregateError).errors).toEqual([first, second]);
  });
});

describe('disposeIfDisposable', () => {
  it('disposes only disposable entries and returns an empty array', () => {
    const cleanup = vi.fn();
    const result = disposeIfDisposable([{ plain: true }, toDisposable(cleanup)]);

    expect(result).toEqual([]);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
});

describe('combinedDisposable', () => {
  it('disposes all combined items at most once', () => {
    const a = vi.fn();
    const b = vi.fn();
    const combined = combinedDisposable(toDisposable(a), toDisposable(b));

    combined.dispose();
    combined.dispose();

    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });
});

describe('DisposableStore', () => {
  it('tracks disposal state and disposes registered items once', () => {
    const store = new DisposableStore();
    const a = vi.fn();
    const b = vi.fn();
    const item = toDisposable(a);

    store.add(item);
    store.add(item);
    store.add(toDisposable(b));
    store.add(AbstractDisposable.None);

    expect(store.isDisposed).toBe(false);

    store.dispose();
    store.dispose();

    expect(store.isDisposed).toBe(true);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('allows reuse after clear even when an item throws', () => {
    const store = new DisposableStore();
    const error = new Error('clear failed');
    const afterError = vi.fn();

    store.add(
      toDisposable(() => {
        throw error;
      })
    );
    store.add(toDisposable(afterError));

    expect(() => store.clear()).toThrow(error);
    expect(afterError).toHaveBeenCalledTimes(1);
    expect(store.isDisposed).toBe(false);

    const next = vi.fn();
    store.add(toDisposable(next));
    store.dispose();

    expect(next).toHaveBeenCalledTimes(1);
  });

  it('throws on self-registration and self-deletion', () => {
    const store = new DisposableStore();

    expect(() => store.add(store)).toThrow(/Cannot register a disposable on itself/);
    expect(() => store.delete(store)).toThrow(/Cannot dispose a disposable on itself/);
  });

  it('warns and does not dispose items added after disposal unless warnings are disabled', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = new DisposableStore();
      store.dispose();

      const leaked = vi.fn();
      store.add(toDisposable(leaked));

      expect(warn).toHaveBeenCalledTimes(1);
      expect(leaked).not.toHaveBeenCalled();

      DisposableStore.DISABLE_DISPOSED_WARNING = true;
      store.add(toDisposable(leaked));
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      DisposableStore.DISABLE_DISPOSED_WARNING = false;
      warn.mockRestore();
    }
  });

  it('deletes and disposes via delete, and removes without disposing via deleteAndLeak', () => {
    const store = new DisposableStore();
    const deletedFn = vi.fn();
    const leakedFn = vi.fn();
    const externalFn = vi.fn();

    const deletedItem = store.add(toDisposable(deletedFn));
    const leakedItem = store.add(toDisposable(leakedFn));
    const externalItem = toDisposable(externalFn);

    store.delete(deletedItem);
    store.delete(externalItem);
    store.deleteAndLeak(leakedItem);

    expect(deletedFn).toHaveBeenCalledTimes(1);
    expect(externalFn).toHaveBeenCalledTimes(1);
    expect(leakedFn).not.toHaveBeenCalled();

    store.dispose();

    expect(deletedFn).toHaveBeenCalledTimes(1);
    expect(leakedFn).not.toHaveBeenCalled();
  });
});

describe('disposeOnReturn', () => {
  it('returns the callback result and disposes all registered items', () => {
    const cleanup = vi.fn();

    const result = disposeOnReturn((store) => {
      store.add(toDisposable(cleanup));
      return 42;
    });

    expect(result).toBe(42);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('disposes registered items even when the callback throws', () => {
    const cleanup = vi.fn();
    const error = new Error('failed inside scope');

    expect(() =>
      disposeOnReturn((store) => {
        store.add(toDisposable(cleanup));
        throw error;
      })
    ).toThrow(error);

    expect(cleanup).toHaveBeenCalledTimes(1);
  });
});

describe('AbstractDisposable', () => {
  it('provides a frozen no-op None disposable', () => {
    expect(Object.isFrozen(AbstractDisposable.None)).toBe(true);
    expect(() => AbstractDisposable.None.dispose()).not.toThrow();
  });

  it('supports subclassing and disposes registered resources', () => {
    class Service extends AbstractDisposable {
      public constructor() {
        super();
      }

      public register<T extends IDisposable>(disposable: T): T {
        return this._register(disposable);
      }
    }

    const service = new Service();
    const cleanup = vi.fn();

    service.register(toDisposable(cleanup));
    expect(() => service.register(service)).toThrow(/Cannot register a disposable on itself/);

    service.dispose();
    service.dispose();

    expect(cleanup).toHaveBeenCalledTimes(1);
  });
});
