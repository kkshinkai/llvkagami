import { describe, expect, it } from 'vitest';
import { ARRAY_SIZE_THRESHOLD, ArraySet } from '../src/array-set.js';

function collectVisited<T>(set: ArraySet<T>): Set<T> {
  const visited = new Set<T>();
  set.visit((item) => visited.add(item));
  return visited;
}

describe('ArraySet', () => {
  it('[AS1] add and remove report whether they changed the set', () => {
    const as = new ArraySet<number>();

    expect(as.add(1)).toBe(true);
    expect(as.add(1)).toBe(false);
    expect(as.remove(1)).toBe(true);
    expect(as.remove(1)).toBe(false);

    for (let i = 0; i < ARRAY_SIZE_THRESHOLD + 1; i++) {
      as.add(i);
    }
    expect(as.add(0)).toBe(false);
    expect(as.remove(0)).toBe(true);
    expect(as.remove(0)).toBe(false);
  });

  it('[AS1] handles undefined elements distinctly from empty slots', () => {
    const as = new ArraySet<number | undefined>();
    expect(as.isEmpty()).toBe(true);
    expect(as.has(undefined)).toBe(false);

    expect(as.add(undefined)).toBe(true);
    expect(as.add(undefined)).toBe(false);
    expect(as.isEmpty()).toBe(false);
    expect(as.size()).toBe(1);
    expect(as.has(undefined)).toBe(true);
    expect([...as]).toEqual([undefined]);

    expect(as.remove(undefined)).toBe(true);
    expect(as.isEmpty()).toBe(true);
    expect(as.has(undefined)).toBe(false);
  });

  it('[AS2] has, size, isEmpty, visit, and iteration agree', () => {
    const as = new ArraySet<number>();

    expect(as.isEmpty()).toBe(true);
    expect(as.size()).toBe(0);
    expect([...as]).toEqual([]);

    as.add(1);
    as.add(2);
    as.add(3);

    expect(as.isEmpty()).toBe(false);
    expect(as.size()).toBe(3);
    expect(as.has(2)).toBe(true);
    expect(as.has(4)).toBe(false);
    expect(new Set([...as])).toEqual(new Set([1, 2, 3]));
    expect(collectVisited(as)).toEqual(new Set([1, 2, 3]));

    as.clear();

    expect(as.isEmpty()).toBe(true);
    expect(as.size()).toBe(0);
    expect(as.has(1)).toBe(false);
    expect([...as]).toEqual([]);
  });

  it('[AS2] preserves visit and iteration order when removing and refilling slots', () => {
    const items = new ArraySet<number>();
    for (const n of [1, 2, 3, 4]) {
      items.add(n);
    }

    items.remove(1);
    items.remove(2);
    items.add(5);
    const visited: number[] = [];
    items.visit((n) => visited.push(n));
    expect(visited).toEqual([4, 3, 5]);
    expect([...items]).toEqual(visited);

    items.clear();
    items.add(6);
    items.add(7);
    expect([...items]).toEqual([6, 7]);
  });

  it('[AS3] behaves identically across the array-to-set promotion boundary', () => {
    const as = new ArraySet<number>();
    const expected = new Set<number>();

    for (let i = 0; i < ARRAY_SIZE_THRESHOLD; i++) {
      expect(as.add(i)).toBe(true);
      expected.add(i);
    }
    expect(as.size()).toBe(ARRAY_SIZE_THRESHOLD);
    expect(collectVisited(as)).toEqual(expected);

    expect(as.add(ARRAY_SIZE_THRESHOLD)).toBe(true);
    expected.add(ARRAY_SIZE_THRESHOLD);

    expect(as.size()).toBe(ARRAY_SIZE_THRESHOLD + 1);
    expect(collectVisited(as)).toEqual(expected);
    expect(new Set([...as])).toEqual(expected);

    for (const value of expected) {
      expect(as.has(value)).toBe(true);
    }

    for (const value of expected) {
      expect(as.remove(value)).toBe(true);
    }
    expect(as.isEmpty()).toBe(true);

    as.add(1);
    as.clear();
    expect(as.isEmpty()).toBe(true);
    expect(as.add(1)).toBe(true);
  });

  it('[AS4] a fresh ArraySet answers every query as empty and survives remove and clear', () => {
    const as = new ArraySet<number>();

    expect(as.has(1)).toBe(false);
    expect(as.size()).toBe(0);
    expect(as.isEmpty()).toBe(true);
    expect([...as]).toEqual([]);
    expect(collectVisited(as)).toEqual(new Set());

    expect(as.remove(1)).toBe(false);
    as.clear();

    expect(as.isEmpty()).toBe(true);
    expect(as.add(1)).toBe(true);
    expect(as.has(1)).toBe(true);
    expect(as.size()).toBe(1);
  });

  it('works with small numbers of things', () => {
    const as = new ArraySet<number>();

    expect(as.isEmpty()).toBe(true);

    as.add(3);
    as.add(5);
    as.add(8);
    as.add(9);

    expect(collectVisited(as)).toEqual(new Set([3, 5, 8, 9]));

    as.remove(8);
    expect(collectVisited(as)).toEqual(new Set([3, 5, 9]));

    as.add(10);
    expect(collectVisited(as)).toEqual(new Set([3, 5, 9, 10]));

    as.add(12);
    expect(collectVisited(as)).toEqual(new Set([3, 5, 9, 10, 12]));

    as.remove(5);
    as.remove(9);
    expect(collectVisited(as)).toEqual(new Set([3, 10, 12]));

    as.remove(9);
    expect(collectVisited(as)).toEqual(new Set([3, 10, 12]));

    as.add(123);
    as.add(234);
    expect(collectVisited(as)).toEqual(new Set([3, 10, 12, 123, 234]));
    expect(as.isEmpty()).toBe(false);

    as.remove(123);
    as.remove(234);
    as.remove(3);
    as.remove(10);
    expect(as.isEmpty()).toBe(false);
    as.remove(12);
    expect(as.isEmpty()).toBe(true);
  });

  it('works with large numbers of things', () => {
    const as = new ArraySet<number>();

    expect(as.isEmpty()).toBe(true);
    for (let i = 0; i < 100; i++) {
      as.add(i);
    }

    expect(collectVisited(as)).toEqual(new Set(Array.from({ length: 100 }, (_, i) => i)));
    expect(as.isEmpty()).toBe(false);

    for (let i = 0; i < 100; i++) {
      as.remove(i);
    }

    expect(collectVisited(as)).toEqual(new Set());
    expect(as.isEmpty()).toBe(true);
  });
});

function createRng(seed: number): () => number {
  let state = seed;
  return () => {
    const x = Math.sin(state++) * 10000;
    return x - Math.floor(x);
  };
}

function runFuzzSeed(seed: number): void {
  const as = new ArraySet<number>();
  const reference = new Set<number>();
  const r = createRng(seed);

  const candidates = Array.from({ length: ARRAY_SIZE_THRESHOLD * 4 }, () => Math.floor(r() * 100));

  for (let i = 0; i < 1000; i++) {
    const num = candidates[Math.floor(r() * candidates.length)];
    const choice = r();
    if (choice < 0.55) {
      expect(as.add(num)).toBe(!reference.has(num));
      reference.add(num);
    } else if (choice < 0.95) {
      expect(as.remove(num)).toBe(reference.has(num));
      reference.delete(num);
    } else {
      as.clear();
      reference.clear();
    }

    expect(collectVisited(as)).toEqual(reference);
    expect(new Set([...as])).toEqual(reference);
    expect(as.size()).toBe(reference.size);
    expect(as.isEmpty()).toBe(reference.size === 0);
    for (const candidate of candidates) {
      expect(as.has(candidate)).toBe(reference.has(candidate));
    }
  }
}

describe('ArraySet fuzzing against a reference Set', () => {
  for (let i = 0; i < 10; i++) {
    const seed = Math.floor(Math.random() * 1_000_000);
    it(`fuzz with seed ${seed}`, () => {
      runFuzzSeed(seed);
    });
  }

  it('passes regression seed 354923', () => {
    runFuzzSeed(354923);
  });
});
