import type { IDisposable } from '@llvkagami/lifecycle';
import { describe, expect, it, vi } from 'vitest';
import {
  ComputedValue,
  DisposableWritableValue,
  Reaction,
  Transaction,
  WritableValue,
} from '../src/index.js';

describe('the epoch clock (EP)', () => {
  it('[EP1] is shared by all WritableValues', () => {
    const startEpoch = Transaction.getCurrentEpoch();
    const a = new WritableValue(1, { name: 'a' });
    const b = new WritableValue(1, { name: 'b' });

    a.set(2);
    expect(Transaction.getCurrentEpoch()).toBe(startEpoch + 1);

    b.set(2);
    expect(Transaction.getCurrentEpoch()).toBe(startEpoch + 2);
  });

  it('[EP2] does not advance when values are created', () => {
    const startEpoch = Transaction.getCurrentEpoch();
    new WritableValue(3, { name: 'a' });
    new ComputedValue(() => 1, { name: 'c' });
    expect(Transaction.getCurrentEpoch()).toBe(startEpoch);
  });

  it('[EP3] advances by exactly one when a WritableValue is set to a new value', () => {
    const startEpoch = Transaction.getCurrentEpoch();
    const a = new WritableValue(3, { name: 'a' });
    a.set(4);
    expect(Transaction.getCurrentEpoch()).toBe(startEpoch + 1);
  });

  it('[EP4] does not advance when a WritableValue is set to an equal value', () => {
    const a = new WritableValue(3, { name: 'a' });
    const startEpoch = Transaction.getCurrentEpoch();
    a.set(3);
    expect(Transaction.getCurrentEpoch()).toBe(startEpoch);
  });

  it('[EP5] records lastChangedEpoch when the value changes', () => {
    const a = new WritableValue(1, { name: 'a' });

    a.set(2);
    const changedEpoch = Transaction.getCurrentEpoch();
    expect(a.getLastChangedEpoch()).toBe(changedEpoch);

    const b = new WritableValue(1, { name: 'b' });
    b.set(2);
    expect(a.getLastChangedEpoch()).toBe(changedEpoch);
  });
});

describe('equality (EQ)', () => {
  it('[EQ1] treats === and Object.is values as equal by default', () => {
    const value = { hello: true };
    const a = new WritableValue(value, { name: 'a' });
    const startEpoch = Transaction.getCurrentEpoch();

    a.set(value);
    expect(Transaction.getCurrentEpoch()).toBe(startEpoch);

    const n = new WritableValue(NaN, { name: 'n' });
    n.set(NaN);
    expect(Transaction.getCurrentEpoch()).toBe(startEpoch);
  });

  it('[EQ1] consults the previous value equals method by default', () => {
    class Box {
      public readonly value: number;
      public constructor(value: number) {
        this.value = value;
      }
      public equals(other: unknown): boolean {
        return other instanceof Box && other.value === this.value;
      }
    }

    const original = new Box(1);
    const a = new WritableValue(original, { name: 'a' });

    a.set(new Box(1));
    expect(a.get()).toBe(original);

    const different = new Box(2);
    a.set(different);
    expect(a.get()).toBe(different);
  });

  it('[EQ2] does not consult the new value equals method', () => {
    const oldValue: { readonly x: number; equals?: () => boolean } = { x: 1 };
    const newValue = { x: 1, equals: () => true };

    const a = new WritableValue(oldValue, { name: 'a' });
    a.set(newValue);

    expect(a.get()).toBe(newValue);
  });

  it('[EQ3] uses custom isEqual instead of default equality when provided', () => {
    const foo = { hello: true };
    const bar = { hello: true };

    const a = new WritableValue(foo, { name: 'a' });
    a.set(bar);
    expect(a.get()).toBe(bar);

    const b = new WritableValue(foo, {
      name: 'b',
      isEqual: (left, right) => left.hello === right.hello,
    });
    b.set(bar);
    expect(b.get()).toBe(foo);
  });

  it('[EQ4] makes setting an equal value a complete no-op', () => {
    const initial = { x: 1 };
    const a = new WritableValue<typeof initial, string>(initial, {
      name: 'a',
      isEqual: (left, right) => left.x === right.x,
      historyLength: 5,
      computeDiff: () => 'diff',
    });

    const effect = vi.fn((reader) => {
      a.read(reader);
    });
    const sub = Reaction.autorun(effect, { name: 'r' });
    expect(effect).toHaveBeenCalledTimes(1);

    const startEpoch = Transaction.getCurrentEpoch();
    const lastChanged = a.getLastChangedEpoch();

    a.set({ x: 1 });

    expect(Transaction.getCurrentEpoch()).toBe(startEpoch);
    expect(a.getLastChangedEpoch()).toBe(lastChanged);
    expect(a.get()).toBe(initial);
    expect(a.getDiffSince(startEpoch)).toEqual([]);
    expect(effect).toHaveBeenCalledTimes(1);

    sub.dispose();
  });
});

describe('WritableValue (A)', () => {
  it('[A1] contains initial data', () => {
    const a = new WritableValue(1);
    expect(a.get()).toBe(1);
  });

  it('[A2] updates with set', () => {
    const a = new WritableValue(1);
    a.set(2);
    expect(a.get()).toBe(2);
  });

  it('[A3] set returns the value after the call', () => {
    const a = new WritableValue(1);
    expect(a.set(2)).toBe(2);
    expect(a.set(2)).toBe(2);
  });

  it('[A4] update(fn) sets the value to fn(currentValue)', () => {
    const startEpoch = Transaction.getCurrentEpoch();
    const a = new WritableValue(1);

    a.update((value) => value + 1);

    expect(a.get()).toBe(2);
    expect(Transaction.getCurrentEpoch()).toBe(startEpoch + 1);
  });

  it('[A5] get() and read(undefined) return the value without capturing a dependency', () => {
    const a = new WritableValue(1, { name: 'a' });
    const effect = vi.fn(() => {
      expect(a.get()).toBe(a.read(undefined));
    });
    const sub = Reaction.autorun(effect, { name: 'r' });

    expect(effect).toHaveBeenCalledTimes(1);

    a.set(2);

    expect(effect).toHaveBeenCalledTimes(1);
    sub.dispose();
  });

  it('[A6] instances are independent of each other', () => {
    const a = new WritableValue(1, { name: 'a' });
    const b = new WritableValue(10, { name: 'b' });

    a.set(2);

    expect(b.get()).toBe(10);
    expect(b.getLastChangedEpoch()).toBeLessThan(a.getLastChangedEpoch());
  });
});

describe('DisposableWritableValue', () => {
  it('disposes replaced values and disposes the active value on container dispose', () => {
    class Resource implements IDisposable {
      public disposedCount = 0;
      public dispose(): void {
        this.disposedCount++;
      }
    }

    const first = new Resource();
    const second = new Resource();
    const cell = new DisposableWritableValue<Resource | undefined>(first);

    // Setting the exact same reference is a no-op and does not dispose it.
    cell.set(first);
    expect(first.disposedCount).toBe(0);

    // Replacing with `second` disposes `first`.
    cell.set(second);
    expect(first.disposedCount).toBe(1);
    expect(second.disposedCount).toBe(0);

    // Disposing the container disposes `second` once.
    cell.dispose();
    cell.dispose();
    expect(cell.isDisposed()).toBe(true);
    expect(second.disposedCount).toBe(1);
  });
});
