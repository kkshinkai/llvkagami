import { describe, expect, it, vi } from 'vitest';
import {
  DisposableMap,
  DisposableSet,
  MutableDisposable,
  toDisposable,
} from '../src/index.js';
import type { IDisposable } from '../src/index.js';

describe('MutableDisposable', () => {
  it('disposes the previous value on reassignment and ignores identical references', () => {
    const mutable = new MutableDisposable();
    const firstFn = vi.fn();
    const secondFn = vi.fn();
    const first = toDisposable(firstFn);
    const second = toDisposable(secondFn);

    expect(mutable.value).toBeUndefined();

    mutable.value = first;
    expect(mutable.value).toBe(first);

    mutable.value = first;
    expect(firstFn).not.toHaveBeenCalled();

    mutable.value = second;
    expect(firstFn).toHaveBeenCalledTimes(1);
    expect(mutable.value).toBe(second);

    mutable.dispose();
    expect(secondFn).toHaveBeenCalledTimes(1);
    expect(mutable.value).toBeUndefined();
  });

  it('supports reusable clear and ownership transfer via clearAndLeak', () => {
    const mutable = new MutableDisposable();
    const clearedFn = vi.fn();
    const leakedFn = vi.fn();

    mutable.value = toDisposable(clearedFn);
    mutable.clear();
    expect(clearedFn).toHaveBeenCalledTimes(1);
    expect(mutable.value).toBeUndefined();

    const leaked = toDisposable(leakedFn);
    mutable.value = leaked;
    expect(mutable.clearAndLeak()).toBe(leaked);
    expect(mutable.value).toBeUndefined();
    expect(leakedFn).not.toHaveBeenCalled();

    mutable.dispose();
    expect(leakedFn).not.toHaveBeenCalled();
  });

  it('ignores assignments after disposal without disposing the assigned value', () => {
    const mutable = new MutableDisposable();
    const afterDisposeFn = vi.fn();

    mutable.dispose();
    mutable.value = toDisposable(afterDisposeFn);

    expect(mutable.value).toBeUndefined();
    expect(afterDisposeFn).not.toHaveBeenCalled();
  });
});

describe('DisposableMap', () => {
  it('manages keyed disposables and disposes overwritten entries by default', () => {
    const map = new DisposableMap<string, IDisposable>();
    const firstFn = vi.fn();
    const secondFn = vi.fn();
    const keptFn = vi.fn();

    const first = toDisposable(firstFn);
    const second = toDisposable(secondFn);
    const kept = toDisposable(keptFn);

    map.set('a', first);
    expect(map.has('a')).toBe(true);
    expect(map.size).toBe(1);
    expect(map.get('a')).toBe(first);

    map.set('a', second);
    expect(firstFn).toHaveBeenCalledTimes(1);
    expect(map.get('a')).toBe(second);

    map.set('a', kept, true);
    expect(secondFn).not.toHaveBeenCalled();
    expect(map.get('a')).toBe(kept);
    expect([...map.keys()]).toEqual(['a']);
    expect([...map.values()]).toEqual([kept]);
    expect([...map]).toEqual([['a', kept]]);

    map.dispose();
    expect(keptFn).toHaveBeenCalledTimes(1);
    expect(map.size).toBe(0);
  });

  it('supports deleteAndDispose, deleteAndLeak, and reusable clearAndDisposeAll', () => {
    const backing = new Map<string, IDisposable>();
    const map = new DisposableMap(backing);
    const deletedFn = vi.fn();
    const leakedFn = vi.fn();
    const clearedFn = vi.fn();
    const afterClearFn = vi.fn();

    const leaked = toDisposable(leakedFn);
    map.set('del', toDisposable(deletedFn));
    map.set('leak', leaked);
    map.set('clear', toDisposable(clearedFn));

    map.deleteAndDispose('del');
    expect(deletedFn).toHaveBeenCalledTimes(1);
    expect(map.has('del')).toBe(false);

    expect(map.deleteAndLeak('leak')).toBe(leaked);
    expect(leakedFn).not.toHaveBeenCalled();
    expect(map.has('leak')).toBe(false);

    map.clearAndDisposeAll();
    expect(clearedFn).toHaveBeenCalledTimes(1);
    expect(map.size).toBe(0);
    expect(backing.size).toBe(0);

    map.set('next', toDisposable(afterClearFn));
    map.dispose();
    expect(afterClearFn).toHaveBeenCalledTimes(1);
  });

  it('aggregates errors in clearAndDisposeAll and still clears the map', () => {
    const map = new DisposableMap<string, IDisposable>();
    const firstErr = new Error('first');
    const secondErr = new Error('second');
    const okFn = vi.fn();

    map.set(
      'a',
      toDisposable(() => {
        throw firstErr;
      })
    );
    map.set('b', toDisposable(okFn));
    map.set(
      'c',
      toDisposable(() => {
        throw secondErr;
      })
    );

    let caught: unknown;
    try {
      map.clearAndDisposeAll();
    } catch (e) {
      caught = e;
    }

    expect(okFn).toHaveBeenCalledTimes(1);
    expect(map.size).toBe(0);
    expect(caught).toBeInstanceOf(AggregateError);
    expect((caught as AggregateError).errors).toEqual([firstErr, secondErr]);
  });

  it('warns when set is called after disposal', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const map = new DisposableMap<string, IDisposable>();
      const lateFn = vi.fn();
      map.dispose();

      map.set('late', toDisposable(lateFn));

      expect(warn).toHaveBeenCalledTimes(1);
      expect(lateFn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('DisposableSet', () => {
  it('supports querying, iteration, deleteAndDispose, deleteAndLeak, and reuse', () => {
    const backing = new Set<IDisposable>();
    const set = new DisposableSet(backing);
    const presentFn = vi.fn();
    const absentFn = vi.fn();
    const leakedFn = vi.fn();
    const clearedFn = vi.fn();
    const afterClearFn = vi.fn();

    const present = toDisposable(presentFn);
    const absent = toDisposable(absentFn);
    const leaked = toDisposable(leakedFn);
    const cleared = toDisposable(clearedFn);

    set.add(present);
    set.add(leaked);
    set.add(cleared);

    expect(set.has(present)).toBe(true);
    expect(set.has(absent)).toBe(false);
    expect(set.size).toBe(3);
    expect([...set.values()]).toEqual([present, leaked, cleared]);
    expect([...set]).toEqual([present, leaked, cleared]);

    // deleteAndDispose only disposes values that are actually in the set
    set.deleteAndDispose(absent);
    expect(absentFn).not.toHaveBeenCalled();

    set.deleteAndDispose(present);
    expect(presentFn).toHaveBeenCalledTimes(1);
    expect(set.has(present)).toBe(false);

    expect(set.deleteAndLeak(absent)).toBeUndefined();
    expect(set.deleteAndLeak(leaked)).toBe(leaked);
    expect(leakedFn).not.toHaveBeenCalled();
    expect(set.has(leaked)).toBe(false);

    set.clearAndDisposeAll();
    expect(clearedFn).toHaveBeenCalledTimes(1);
    expect(set.size).toBe(0);
    expect(backing.size).toBe(0);

    set.add(toDisposable(afterClearFn));
    set.dispose();
    expect(afterClearFn).toHaveBeenCalledTimes(1);
    expect(set.size).toBe(0);
  });

  it('aggregates errors in clearAndDisposeAll and warns on add after disposal', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const set = new DisposableSet<IDisposable>();
      const firstErr = new Error('first');
      const secondErr = new Error('second');
      const okFn = vi.fn();

      set.add(
        toDisposable(() => {
          throw firstErr;
        })
      );
      set.add(toDisposable(okFn));
      set.add(
        toDisposable(() => {
          throw secondErr;
        })
      );

      let caught: unknown;
      try {
        set.clearAndDisposeAll();
      } catch (e) {
        caught = e;
      }

      expect(okFn).toHaveBeenCalledTimes(1);
      expect(set.size).toBe(0);
      expect(caught).toBeInstanceOf(AggregateError);
      expect((caught as AggregateError).errors).toEqual([firstErr, secondErr]);

      set.dispose();
      const lateFn = vi.fn();
      set.add(toDisposable(lateFn));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(lateFn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
