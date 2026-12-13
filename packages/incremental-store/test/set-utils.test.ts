import { describe, expect, it } from 'vitest';
import { diffSets, IncrementalSetConstructor, intersectSets } from '../src/index.js';

describe('intersectSets and diffSets (SU)', () => {
  it('[SU1] intersectSets returns common elements, empty for [], and a copy for [single]', () => {
    expect(
      intersectSets([new Set([1, 2, 3, 4]), new Set([2, 3, 4, 5]), new Set([3, 4, 5, 6])])
    ).toEqual(new Set([3, 4]));
    expect(intersectSets([new Set([1, 2, 3]), new Set([4, 5, 6])])).toEqual(new Set());
    expect(intersectSets([new Set([1, 2, 3]), new Set(), new Set([2, 3, 4])])).toEqual(
      new Set()
    );
    expect(intersectSets([])).toEqual(new Set());

    const single = new Set([1, 2, 3]);
    const copy = intersectSets([single]);
    expect(copy).not.toBe(single);
    expect(copy).toEqual(single);
  });

  it('[SU2] diffSets reports only populated keys and returns undefined when identical', () => {
    expect(diffSets(new Set(['a', 'b']), new Set(['a', 'b', 'c']))).toEqual({
      added: new Set(['c']),
    });
    expect(diffSets(new Set(['a', 'b', 'c']), new Set(['a', 'b']))).toEqual({
      removed: new Set(['c']),
    });
    expect(diffSets(new Set(['a', 'b']), new Set(['b', 'c']))).toEqual({
      added: new Set(['c']),
      removed: new Set(['a']),
    });
    expect(diffSets(new Set(['a', 'b']), new Set(['a', 'b']))).toBeUndefined();
    expect(diffSets(new Set(), new Set())).toBeUndefined();

    const obj1 = { id: 1 };
    const obj2 = { id: 2 };
    const obj3 = { id: 3 };
    expect(diffSets(new Set([obj1, obj2]), new Set([obj2, obj3]))).toEqual({
      added: new Set([obj3]),
      removed: new Set([obj1]),
    });
  });
});

describe('IncrementalSetConstructor (ISC)', () => {
  it('[ISC1] returns undefined when net membership did not change', () => {
    const idle = new IncrementalSetConstructor(new Set(['a', 'b']));
    expect(idle.get()).toBeUndefined();

    const dupAdd = new IncrementalSetConstructor(new Set(['a', 'b']));
    dupAdd.add('a');
    dupAdd.remove('missing');
    expect(dupAdd.get()).toBeUndefined();

    const addRemove = new IncrementalSetConstructor(new Set(['a', 'b']));
    addRemove.add('c');
    addRemove.remove('c');
    expect(addRemove.get()).toBeUndefined();

    const removeAdd = new IncrementalSetConstructor(new Set(['a', 'b']));
    removeAdd.remove('a');
    removeAdd.add('a');
    expect(removeAdd.get()).toBeUndefined();
  });

  it('[ISC2] [ISC3] produces clean diffs without mutating original or leaving empty diff keys', () => {
    const original = new Set(['a', 'b', 'c']);
    const ctor = new IncrementalSetConstructor(original);
    ctor.remove('a');
    ctor.remove('b');
    ctor.add('d');
    ctor.add('a'); // restore 'a'
    ctor.add('e');
    ctor.remove('e'); // cancel 'e'

    const result = ctor.get();
    expect(result).toEqual({
      value: new Set(['a', 'c', 'd']),
      diff: {
        added: new Set(['d']),
        removed: new Set(['b']),
      },
    });
    expect(original).toEqual(new Set(['a', 'b', 'c']));

    const onlyRemoval = new IncrementalSetConstructor(new Set(['a']));
    onlyRemoval.add('b');
    onlyRemoval.remove('b');
    onlyRemoval.remove('a');
    const removalResult = onlyRemoval.get()!;
    expect(removalResult).toEqual({
      value: new Set(),
      diff: { removed: new Set(['a']) },
    });
    expect('added' in removalResult.diff).toBe(false);
  });
});
