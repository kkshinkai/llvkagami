import { describe, expect, test } from 'vitest';
import {
  ComputedValue,
  IncrementalContext,
  Reaction,
  WritableValue,
  type IIncrementalValue,
  type IReader,
} from '../src/index.js';

function repeat<T>(count: number, fn: (index: number) => T): T[] {
  const result = new Array<T>(count);
  for (let i = 0; i < count; i++) {
    result[i] = fn(i);
  }
  return result;
}

class RandomSource {
  private _seed: number;

  public constructor(seed: number) {
    this._seed = seed;
  }

  public nextFloat(): number {
    this._seed = (this._seed * 9301 + 49297) % 233280;
    return this._seed / 233280;
  }

  public nextInt(max: number): number {
    return Math.floor(this.nextFloat() * max);
  }

  public nextIntInRange(min: number, max: number): number {
    return this.nextInt(max - min) + min;
  }

  public nextId(): string {
    return this.nextInt(Number.MAX_SAFE_INTEGER).toString(36);
  }

  public selectOne<T>(arr: readonly T[]): T {
    return arr[this.nextInt(arr.length)];
  }

  public choice(probability: number): boolean {
    return this.nextFloat() < probability;
  }

  public executeOne<TResult>(
    choicesMap: Record<string, (() => TResult) | { readonly weight?: number; do(): TResult }>
  ): TResult {
    const entries = Object.values(choicesMap).map((entry) =>
      typeof entry === 'function' ? { weight: 1, do: entry } : entry
    );
    const totalWeight = entries.reduce((sum, entry) => sum + (entry.weight ?? 1), 0);
    const target = this.nextInt(totalWeight);
    let cursor = 0;
    for (const entry of entries) {
      cursor += entry.weight ?? 1;
      if (target < cursor) {
        return entry.do();
      }
    }
    throw new Error('Unreachable');
  }
}

const LETTERS = ['a', 'b', 'c', 'd', 'e', 'f'] as const;
type Letter = (typeof LETTERS)[number];

function unpack(value: unknown, reader: IReader | undefined): Letter {
  if (ComputedValue.is(value) || WritableValue.is(value)) {
    return unpack(value.read(reader), reader);
  }
  return value as Letter;
}

interface FuzzSystemState {
  atoms: Record<string, WritableValue<Letter>>;
  atomsInAtoms: Record<string, WritableValue<WritableValue<Letter>>>;
  derivations: Record<string, { derivation: ComputedValue<Letter>; sneakyGet: () => Letter }>;
  derivationsInDerivations: Record<string, ComputedValue<ComputedValue<Letter>>>;
  atomsInDerivations: Record<string, ComputedValue<WritableValue<Letter>>>;
  reactors: Record<
    string,
    {
      reactor: Reaction<void>;
      result: string | null;
      dependencies: IIncrementalValue<any>[];
      transacting: boolean;
      deferred: boolean;
    }
  >;
}

type Op =
  | { readonly type: 'update_atom'; readonly id: string; readonly value: Letter }
  | { readonly type: 'update_atom_in_atom'; readonly id: string; readonly atomId: string }
  | { readonly type: 'deref_derivation'; readonly id: string }
  | { readonly type: 'deref_derivation_in_derivation'; readonly id: string }
  | { readonly type: 'deref_atom_in_derivation'; readonly id: string }
  | { readonly type: 'run_several_ops_in_transaction'; readonly ops: Op[] }
  | { readonly type: 'start_reactor'; readonly id: string }
  | { readonly type: 'stop_reactor'; readonly id: string }
  | {
      readonly type: 'deref_derivation_in_transaction';
      readonly id: string;
      readonly atomId: string;
      readonly value: Letter;
    }
  | { readonly type: 'flush_deferred' };

class FuzzHarness {
  public readonly context = new IncrementalContext();
  public readonly source: RandomSource;
  public deferredExecutes: Array<() => void> = [];
  public readonly systemState: FuzzSystemState = {
    atoms: {},
    atomsInAtoms: {},
    derivations: {},
    derivationsInDerivations: {},
    atomsInDerivations: {},
    reactors: {},
  };

  public constructor(seed: number) {
    this.source = new RandomSource(seed);

    repeat(this.source.nextIntInRange(1, 10), () => {
      const id = this.source.nextId();
      this.systemState.atoms[id] = new WritableValue(
        this.context,
        this.source.selectOne(LETTERS),
        { name: id }
      );
    });

    repeat(this.source.nextIntInRange(1, 10), () => {
      const id = this.source.nextId();
      this.systemState.atomsInAtoms[id] = new WritableValue(
        this.context,
        this.source.selectOne(Object.values(this.systemState.atoms)),
        { name: id }
      );
    });

    repeat(this.source.nextIntInRange(1, 10), () => {
      const id = this.source.nextId();
      const target = this.source.selectOne(Object.values(this.systemState.atoms));
      this.systemState.atomsInDerivations[id] = new ComputedValue(this.context, () => target, {
        name: id,
      });
    });

    repeat(this.source.nextIntInRange(1, 10), () => {
      const id = this.source.nextId();
      const candidates: unknown[] = [
        ...Object.values(this.systemState.atoms),
        ...Object.values(this.systemState.atomsInAtoms),
        ...Object.values(this.systemState.atomsInDerivations),
        ...Object.values(this.systemState.derivations).map((d) => d.derivation),
      ];
      const inputA = this.source.selectOne(candidates);
      const inputB = this.source.selectOne(candidates);
      const inputC = this.source.selectOne(candidates);
      const inputD = this.source.selectOne(candidates);

      this.systemState.derivations[id] = {
        derivation: new ComputedValue(
          this.context,
          (reader) => {
            if (unpack(inputA, reader) === unpack(inputB, reader)) {
              return unpack(inputC, reader);
            }
            return unpack(inputD, reader);
          },
          { name: id }
        ),
        sneakyGet: () => {
          if (this._unpackSneaky(inputA) === this._unpackSneaky(inputB)) {
            return this._unpackSneaky(inputC);
          }
          return this._unpackSneaky(inputD);
        },
      };
    });

    repeat(this.source.nextIntInRange(1, 10), () => {
      const id = this.source.nextId();
      const target = this.source.selectOne(
        Object.values(this.systemState.derivations).map((d) => d.derivation)
      );
      this.systemState.derivationsInDerivations[id] = new ComputedValue(
        this.context,
        () => target,
        { name: id }
      );
    });

    const writableAtoms = Object.values(this.systemState.atoms);

    repeat(this.source.nextIntInRange(1, 10), () => {
      const reactorId = this.source.nextId();
      const dependencies: IIncrementalValue<any>[] = [];

      repeat(this.source.nextIntInRange(1, 3), () => {
        this.source.executeOne({
          atom: () => {
            dependencies.push(this.source.selectOne(Object.values(this.systemState.atoms)));
          },
          atomInAtom: () => {
            dependencies.push(this.source.selectOne(Object.values(this.systemState.atomsInAtoms)));
          },
          derivation: () => {
            dependencies.push(
              this.source.selectOne(
                Object.values(this.systemState.derivations).map((d) => d.derivation)
              )
            );
          },
          derivationInDerivation: () => {
            dependencies.push(
              this.source.selectOne(Object.values(this.systemState.derivationsInDerivations))
            );
          },
          atomInDerivation: () => {
            dependencies.push(
              this.source.selectOne(Object.values(this.systemState.atomsInDerivations))
            );
          },
        });
        dependencies.push(this.source.selectOne(Object.values(this.systemState.atoms)));
      });

      const transacting = writableAtoms.length > 0 && this.source.choice(0.3);
      const deferred = !transacting && this.source.choice(0.3);
      const writeAtom = transacting
        ? writableAtoms.splice(this.source.nextInt(writableAtoms.length), 1)[0]
        : null;
      const writeLetter = this.source.selectOne(LETTERS);

      const effectBody = (reader: IReader): void => {
        this.systemState.reactors[reactorId].result = dependencies
          .map((dep) => unpack(dep, reader))
          .join(':');
      };

      const effect = writeAtom
        ? (reader: IReader): void => {
            const scope = this.context.joinOrBeginTransaction();
            try {
              writeAtom.set(writeLetter);
              effectBody(reader);
              scope.commit();
            } finally {
              scope.dispose();
            }
          }
        : effectBody;

      this.systemState.reactors[reactorId] = {
        reactor: new Reaction(this.context, effect, {
          name: reactorId,
          scheduler: deferred
            ? { schedule: (execute) => this.deferredExecutes.push(execute) }
            : undefined,
        }),
        result: '',
        dependencies,
        transacting,
        deferred,
      };
    });
  }

  public getResultComparisons(): {
    expected: Record<string, string>;
    actual: Record<string, string | null>;
  } {
    const expected: Record<string, string> = {};
    const actual: Record<string, string | null> = {};

    for (const [id, entry] of Object.entries(this.systemState.reactors)) {
      if (!entry.reactor.isActivelyListening()) {
        continue;
      }
      if (entry.deferred && this.deferredExecutes.length > 0) {
        continue;
      }
      expected[id] = entry.dependencies.map((d) => this._unpackSneaky(d)).join(':');
      actual[id] = entry.result;
    }

    return { expected, actual };
  }

  public getNextOp(): Op {
    return this.source.executeOne<Op>({
      updateAtom: () => ({
        type: 'update_atom',
        id: this.source.selectOne(Object.keys(this.systemState.atoms)),
        value: this.source.selectOne(LETTERS),
      }),
      updateAtomInAtom: () => ({
        type: 'update_atom_in_atom',
        id: this.source.selectOne(Object.keys(this.systemState.atomsInAtoms)),
        atomId: this.source.selectOne(Object.keys(this.systemState.atoms)),
      }),
      derefAtomInDerivation: () => ({
        type: 'deref_atom_in_derivation',
        id: this.source.selectOne(Object.keys(this.systemState.atomsInDerivations)),
      }),
      derefDerivationInDerivation: () => ({
        type: 'deref_derivation_in_derivation',
        id: this.source.selectOne(Object.keys(this.systemState.derivationsInDerivations)),
      }),
      derefDerivation: () => ({
        type: 'deref_derivation',
        id: this.source.selectOne(Object.keys(this.systemState.derivations)),
      }),
      runSeveralInTransaction: () => ({
        type: 'run_several_ops_in_transaction',
        ops: repeat(this.source.nextIntInRange(2, 10), () => this.getNextOp()),
      }),
      startReactor: () => ({
        type: 'start_reactor',
        id: this.source.selectOne(Object.keys(this.systemState.reactors)),
      }),
      stopReactor: () => ({
        type: 'stop_reactor',
        id: this.source.selectOne(Object.keys(this.systemState.reactors)),
      }),
      derefDerivationInTransaction: () => ({
        type: 'deref_derivation_in_transaction',
        id: this.source.selectOne(Object.keys(this.systemState.derivations)),
        atomId: this.source.selectOne(Object.keys(this.systemState.atoms)),
        value: this.source.selectOne(LETTERS),
      }),
      flushDeferred: () => ({ type: 'flush_deferred' }),
    });
  }

  public applyOp(op: Op): void {
    switch (op.type) {
      case 'update_atom':
        this.systemState.atoms[op.id].set(op.value);
        break;
      case 'deref_atom_in_derivation':
        this.systemState.atomsInDerivations[op.id].read(undefined);
        break;
      case 'deref_derivation': {
        const { derivation, sneakyGet } = this.systemState.derivations[op.id];
        const actual = derivation.read(undefined);
        const expected = sneakyGet();
        if (actual !== expected) {
          throw new Error(
            `derivation ${op.id} returned ${String(actual)}, expected ${String(expected)}`
          );
        }
        break;
      }
      case 'deref_derivation_in_derivation':
        this.systemState.derivationsInDerivations[op.id].read(undefined);
        break;
      case 'update_atom_in_atom':
        this.systemState.atomsInAtoms[op.id].set(this.systemState.atoms[op.atomId]);
        break;
      case 'run_several_ops_in_transaction': {
        const scope = this.context.joinOrBeginTransaction();
        try {
          for (const childOp of op.ops) {
            this.applyOp(childOp);
          }
          scope.commit();
        } finally {
          scope.dispose();
        }
        break;
      }
      case 'start_reactor':
        this.systemState.reactors[op.id].reactor.start();
        break;
      case 'stop_reactor':
        this.systemState.reactors[op.id].reactor.stop();
        break;
      case 'deref_derivation_in_transaction': {
        const { derivation, sneakyGet } = this.systemState.derivations[op.id];
        const scope = this.context.joinOrBeginTransaction();
        try {
          this.systemState.atoms[op.atomId].set(op.value);
          const actual = derivation.read(undefined);
          const expected = sneakyGet();
          if (actual !== expected) {
            throw new Error(
              `derivation ${op.id} inside transaction returned ${String(actual)}, expected ${String(expected)}`
            );
          }
          scope.commit();
        } finally {
          scope.dispose();
        }
        break;
      }
      case 'flush_deferred': {
        const queued = this.deferredExecutes;
        this.deferredExecutes = [];
        for (const execute of queued) {
          execute();
        }
        break;
      }
    }
  }

  private _unpackSneaky(value: unknown): Letter {
    if (ComputedValue.is(value)) {
      const name = value.getName();
      if (this.systemState.derivations[name]) {
        return this.systemState.derivations[name].sneakyGet();
      }
      return this._unpackSneaky((value as any)._evaluateWithoutCapture(false));
    }
    if (WritableValue.is(value)) {
      return this._unpackSneaky((value as any)._current);
    }
    return value as Letter;
  }
}

function runFuzz(seed: number): void {
  const harness = new FuzzHarness(seed);
  for (let i = 0; i < 1000; i++) {
    harness.applyOp(harness.getNextOp());
    const { expected, actual } = harness.getResultComparisons();
    expect(expected).toEqual(actual);
  }
}

describe('incremental-value state-machine fuzz suite', () => {
  for (let i = 0; i < 20; i++) {
    const seed = Math.floor(Math.random() * 1_000_000);
    test(`fuzz seed ${seed}`, () => {
      runFuzz(seed);
    });
  }

  test('regression seed 728608', () => {
    runFuzz(728608);
  });
});
