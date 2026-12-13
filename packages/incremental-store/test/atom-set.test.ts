import { Autorun, IncrementalContext } from '@llvkagami/incremental-value';
import { DisposableStore } from '@llvkagami/lifecycle';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AtomSet } from '../src/index.js';

describe('AtomSet (AS)', () => {
  let context: IncrementalContext;
  let disposables: DisposableStore;

  beforeEach(() => {
    context = new IncrementalContext();
    disposables = new DisposableStore();
  });

  afterEach(() => {
    disposables.dispose();
  });

  it('[AS1] add, has, delete, deleteMany, clear, getSize, iterators, and forEach work', () => {
    const set = new AtomSet<string>(context, ['a', 'b']);
    expect(Object.prototype.toString.call(set)).toBe('[object AtomSet]');
    expect(set.getSize()).toBe(2);
    expect(set.has('a')).toBe(true);
    expect(set.has('missing')).toBe(false);

    expect(set.add('c')).toBe(set);
    expect(set.add('a')).toBe(set);
    expect(set.getSize()).toBe(3);

    expect(Array.from(set.keys())).toEqual(['a', 'b', 'c']);
    expect(Array.from(set.values())).toEqual(['a', 'b', 'c']);
    expect(Array.from(set)).toEqual(['a', 'b', 'c']);
    expect(Array.from(set.entries())).toEqual([
      ['a', 'a'],
      ['b', 'b'],
      ['c', 'c'],
    ]);

    const thisArg = { marker: 1 };
    const seen: [string, string][] = [];
    set.forEach(function (this: typeof thisArg, v1, v2, owner) {
      expect(this).toBe(thisArg);
      expect(owner).toBe(set);
      seen.push([v1, v2]);
    }, thisArg);
    expect(seen).toEqual([
      ['a', 'a'],
      ['b', 'b'],
      ['c', 'c'],
    ]);

    expect(set.delete('a')).toBe(true);
    expect(set.delete('a')).toBe(false);
    expect(set.deleteMany(['b', 'missing'])).toEqual(['b']);
    expect(set.getSize()).toBe(1);

    set.clear();
    expect(set.getSize()).toBe(0);
  });

  it('[AS2] readHas, readSize, and readValues track dependencies accurately', () => {
    const set = new AtomSet<string>(context, ['a']);
    const hasA: boolean[] = [];
    const valuesLog: string[][] = [];

    disposables.add(
      new Autorun(context, (reader) => {
        hasA.push(set.readHas('a', reader));
      })
    );
    disposables.add(
      new Autorun(context, (reader) => {
        valuesLog.push(Array.from(set.readValues(reader)));
      })
    );

    expect(hasA).toEqual([true]);
    expect(valuesLog).toEqual([['a']]);

    // Adding 'b' updates readValues but does NOT trigger per-element readHas('a')
    set.add('b');
    expect(hasA).toEqual([true]);
    expect(valuesLog).toEqual([['a'], ['a', 'b']]);

    set.delete('a');
    expect(hasA).toEqual([true, false]);
    expect(valuesLog).toEqual([['a'], ['a', 'b'], ['b']]);

    set.add('a');
    expect(hasA).toEqual([true, false, true]);
  });
});
