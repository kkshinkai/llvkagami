import {
  Autorun,
  EqualityComparer,
  IncrementalContext,
  type IEquatable,
} from '@llvkagami/incremental-value';
import { DisposableStore } from '@llvkagami/lifecycle';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AtomMap } from '../src/index.js';

class PriceTag implements IEquatable<PriceTag> {
  public readonly cents: number;
  public constructor(cents: number) {
    this.cents = cents;
  }
  public equals(other: PriceTag): boolean {
    return this.cents === other.cents;
  }
}

class NestedOffer implements IEquatable<NestedOffer> {
  public readonly price: PriceTag;
  public constructor(price: PriceTag) {
    this.price = price;
  }
  public equals(other: NestedOffer): boolean {
    return this.price.equals(other.price);
  }
}

describe('AtomMap (AM)', () => {
  let context: IncrementalContext;
  let disposables: DisposableStore;

  beforeEach(() => {
    context = new IncrementalContext();
    disposables = new DisposableStore();
  });

  afterEach(() => {
    disposables.dispose();
  });

  it('[AM1] [AM2] read and readHas subscribe per present key and wake on insertion of absent keys', () => {
    const map = new AtomMap<string, number>(context, [['a', 1]]);

    const seenB: (number | undefined)[] = [];
    const seenA: (number | undefined)[] = [];
    const seenHasB: boolean[] = [];

    disposables.add(
      new Autorun(context, (reader) => {
        seenB.push(map.read('b', reader));
      })
    );
    disposables.add(
      new Autorun(context, (reader) => {
        seenA.push(map.read('a', reader));
      })
    );
    disposables.add(
      new Autorun(context, (reader) => {
        seenHasB.push(map.readHas('b', reader));
      })
    );

    expect(seenA).toEqual([1]);
    expect(seenB).toEqual([undefined]);
    expect(seenHasB).toEqual([false]);

    // Inserting, updating, and deleting 'b' and 'c' never re-runs the reader of present key 'a'
    map.set('b', 10);
    expect(seenB).toEqual([undefined, 10]);
    expect(seenHasB).toEqual([false, true]);
    expect(seenA).toEqual([1]);

    map.set('c', 99);
    map.set('b', 20);
    map.delete('c');
    expect(seenB).toEqual([undefined, 10, 20]);
    expect(seenA).toEqual([1]);

    map.delete('b');
    expect(seenB).toEqual([undefined, 10, 20, undefined]);
    expect(seenHasB).toEqual([false, true, true, false]);
    expect(seenA).toEqual([1]);

    // Updating 'a' triggers only 'a'
    map.set('a', 2);
    expect(seenA).toEqual([1, 2]);
  });

  it('[AM1] explicit undefined reader never captures dependencies across read methods', () => {
    const map = new AtomMap<string, number>(context, [['a', 1]]);
    let runs = 0;

    disposables.add(
      new Autorun(context, () => {
        runs++;
        void map.read('a', undefined);
        void map.readHas('a', undefined);
        void map.readSize(undefined);
        void Array.from(map.readEntries(undefined));
        void Array.from(map.readKeys(undefined));
        void Array.from(map.readValues(undefined));
      })
    );

    expect(runs).toBe(1);
    map.set('a', 2);
    map.set('b', 3);
    map.delete('a');
    expect(runs).toBe(1);
  });

  it('[AM3] defaults to strict equality, honors explicit EqualityComparer, and isolates UNINITIALIZED on delete', () => {
    const defaultMap = new AtomMap<string, NestedOffer>(context);
    defaultMap.set('offer', new NestedOffer(new PriceTag(100)));
    // Deleting an entry with nested `.equals` under default strict equality never invokes `.equals(UNINITIALIZED)`
    expect(defaultMap.delete('offer')).toBe(true);

    const map = new AtomMap<string, NestedOffer>(context, undefined, {
      isEqual: EqualityComparer.forEquatable(),
    });
    expect(map.set('item', new NestedOffer(new PriceTag(100)))).toBe(map);

    let runs = 0;
    disposables.add(
      new Autorun(context, (reader) => {
        runs++;
        map.read('item', reader);
      })
    );
    expect(runs).toBe(1);

    // Value-equal NestedOffer does not invalidate readers when EqualityComparer.forEquatable is configured
    map.set('item', new NestedOffer(new PriceTag(100)));
    expect(runs).toBe(1);

    map.update('item', (o) => new NestedOffer(new PriceTag(o.price.cents + 50)));
    expect(runs).toBe(2);
    expect(map.read('item', undefined)?.price.cents).toBe(150);

    expect(map.delete('item')).toBe(true);
    expect(() => map.update('missing', (o) => o)).toThrow('AtomMap: key "missing" not found.');
  });

  it('[AM4] [AM5] delete, deleteMany, and clear batch updates atomically', () => {
    const map = new AtomMap<string, number>(context, [
      ['a', 1],
      ['b', 2],
      ['c', 3],
      ['d', 4],
    ]);

    const sizes: number[] = [];
    const cReads: (number | undefined)[] = [];
    disposables.add(new Autorun(context, (reader) => sizes.push(map.readSize(reader))));
    disposables.add(new Autorun(context, (reader) => cReads.push(map.read('c', reader))));

    expect(sizes).toEqual([4]);
    expect(cReads).toEqual([3]);

    const deleted = map.deleteMany(['a', 'b', 'missing']);
    expect(deleted).toEqual([
      ['a', 1],
      ['b', 2],
    ]);
    // Single atomic reaction for the whole batch; unaffected 'c' does not re-run
    expect(sizes).toEqual([4, 2]);
    expect(cReads).toEqual([3]);

    expect(map.deleteMany([])).toEqual([]);
    expect(sizes).toEqual([4, 2]);

    map.clear();
    expect(map.readSize(undefined)).toBe(0);
    expect(sizes).toEqual([4, 2, 0]);
    expect(cReads).toEqual([3, undefined]);
  });

  it('[AM6] [AM8] readEntries, readForEach thisArg, mid-iteration deletions, and Symbol.toStringTag', () => {
    const map = new AtomMap<string, number>(context, [
      ['a', 1],
      ['b', 2],
      ['c', 3],
    ]);
    expect(Object.prototype.toString.call(map)).toBe('[object AtomMap]');

    const thisArg = { tag: 'ctx' };
    const collected: [string, number][] = [];
    map.readForEach(
      undefined,
      function (this: typeof thisArg, value, key, owner) {
        expect(this).toBe(thisArg);
        expect(owner).toBe(map);
        collected.push([key, value]);
      },
      thisArg
    );
    expect(collected).toEqual([
      ['a', 1],
      ['b', 2],
      ['c', 3],
    ]);

    const trackedSnapshots: [string, number][][] = [];
    disposables.add(
      new Autorun(context, (reader) => {
        trackedSnapshots.push(Array.from(map.readEntries(reader)));
      })
    );
    expect(trackedSnapshots).toHaveLength(1);
    map.set('b', 20);
    expect(trackedSnapshots).toHaveLength(2);
    expect(trackedSnapshots[1]).toEqual([
      ['a', 1],
      ['b', 20],
      ['c', 3],
    ]);

    // Mid-iteration deletion skips unvisited deleted keys
    const visited: string[] = [];
    for (const [key] of map.readEntries(undefined)) {
      visited.push(key);
      if (visited.length === 1) {
        for (const candidate of ['a', 'b', 'c']) {
          if (candidate !== key) {
            map.delete(candidate);
          }
        }
      }
    }
    expect(visited).toHaveLength(1);
  });

  it('[AM7] rolls back additions, updates, deletions, and delete-then-set inside transactions', () => {
    const map = new AtomMap<string, number>(context, [
      ['a', 1],
      ['b', 2],
    ]);

    const outer = context.beginTransaction();
    try {
      map.set('c', 3);
      map.set('a', 10);

      const inner = context.beginTransaction();
      try {
        map.delete('b');
        map.set('b', 99);
        map.set('d', 4);
        inner.abort();
      } finally {
        inner.dispose();
      }

      expect(map.read('b', undefined)).toBe(2);
      expect(map.readHas('d', undefined)).toBe(false);
      expect(map.read('a', undefined)).toBe(10);
      expect(map.read('c', undefined)).toBe(3);

      outer.abort();
    } finally {
      outer.dispose();
    }

    expect(Array.from(map.readEntries(undefined))).toEqual([
      ['a', 1],
      ['b', 2],
    ]);
  });

  it('[AM9] getOrInsert and getOrInsertComputed invoke callback only when key is absent', () => {
    const map = new AtomMap<string, number>(context, [['a', 1]]);
    const compute = vi.fn((k: string) => k.length * 10);

    expect(map.getOrInsert('a', 99, undefined)).toBe(1);
    expect(map.getOrInsertComputed('a', compute, undefined)).toBe(1);
    expect(compute).not.toHaveBeenCalled();

    expect(map.getOrInsertComputed('hello', compute, undefined)).toBe(50);
    expect(compute).toHaveBeenCalledTimes(1);
    expect(map.read('hello', undefined)).toBe(50);
  });
});
