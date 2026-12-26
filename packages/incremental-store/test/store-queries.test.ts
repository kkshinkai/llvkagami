import {
  Autorun,
  ComputedValue,
  EMPTY_ARRAY,
  EqualityComparer,
  IncrementalContext,
  RESET_VALUE,
  WritableValue,
  type IEquatable,
} from '@llvkagami/incremental-value';
import { DisposableStore } from '@llvkagami/lifecycle';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Store,
  StoreCondition,
  type IRecord,
  type RecordId,
} from '../src/index.js';

type NoteColor = 'yellow' | 'blue' | 'pink';

class StickyNote implements IRecord<'sticky', RecordId<StickyNote>>, IEquatable<StickyNote> {
  public static readonly type = 'sticky' as const;
  public readonly type = StickyNote.type;
  public readonly id: RecordId<StickyNote>;
  private readonly _text: string;
  private readonly _color: NoteColor;
  private readonly _x: number;
  private readonly _tag: string | undefined;

  public constructor(
    id: RecordId<StickyNote>,
    text: string,
    color: NoteColor,
    x: number,
    tag?: string
  ) {
    this.id = id;
    this._text = text;
    this._color = color;
    this._x = x;
    this._tag = tag;
  }

  public getText(): string {
    return this._text;
  }

  public getColor(): NoteColor {
    return this._color;
  }

  public getX(): number {
    return this._x;
  }

  public getTag(): string | undefined {
    return this._tag;
  }

  public withText(text: string): StickyNote {
    return new StickyNote(this.id, text, this._color, this._x, this._tag);
  }

  public withColor(color: NoteColor): StickyNote {
    return new StickyNote(this.id, this._text, color, this._x, this._tag);
  }

  public withX(x: number): StickyNote {
    return new StickyNote(this.id, this._text, this._color, x, this._tag);
  }

  public equals(other: StickyNote): boolean {
    return (
      this.id === other.id &&
      this._text === other._text &&
      this._color === other._color &&
      this._x === other._x &&
      this._tag === other._tag
    );
  }
}

interface DocRecord extends IRecord<'doc', RecordId<DocRecord>> {
  readonly title: string;
  readonly metadata: {
    readonly sessionId?: string;
    readonly extras?: {
      readonly region: string;
    };
  };
}

type TestRecord = StickyNote | DocRecord;

describe('StoreTable history, indexes, conditions and queries (QH, QI, QQ, QE)', () => {
  let context: IncrementalContext;
  let store: Store<TestRecord>;
  let disposables: DisposableStore;

  beforeEach(() => {
    context = new IncrementalContext();
    store = new Store<TestRecord>(context);
    disposables = new DisposableStore();
    disposables.add(store);
  });

  afterEach(() => {
    disposables.dispose();
  });

  it('[QH1] [QH2] [QH3] table.history() caches per type, isolates types, and cancels round-trip windows', () => {
    const stickies = store.getTable(StickyNote, {
      isEqual: EqualityComparer.forEquatable(),
    });
    const docs = store.getTable<DocRecord>('doc');

    expect(store.getTable(StickyNote)).toBe(stickies);
    expect(stickies.history()).toBe(stickies.history());

    const n1 = new StickyNote(stickies.createId('1'), 'Hello', 'yellow', 10);
    store.put([n1]);

    const stickyHistory = stickies.history();
    const baselineValue = stickyHistory.read(undefined);
    const rev1 = context.getRevision();

    // Mutating `doc` leaves `stickyHistory` untouched (QH3)
    store.put([
      {
        id: docs.createId('d1'),
        type: 'doc',
        title: 'Spec',
        metadata: { sessionId: 'alpha' },
      },
    ]);
    expect(stickyHistory.read(undefined)).toBe(baselineValue);
    expect(stickyHistory.getDiffSince(rev1)).toEqual([]);

    // Add -> update -> remove of a new sticky note within one window cancels out completely (QH2)
    const transient = new StickyNote(stickies.createId('temp'), 'T1', 'blue', 0);
    store.put([transient]);
    store.update(transient.id, (n) => n.withText('T2'));
    store.remove([transient.id]);
    expect(stickyHistory.read(undefined)).toBe(baselineValue);

    // Remove -> put back equal class instance also cancels out when table `isEqual` is configured (QH2)
    store.remove([n1.id]);
    store.put([new StickyNote(n1.id, 'Hello', 'yellow', 10)]);
    expect(stickyHistory.read(undefined)).toBe(baselineValue);
  });

  it('[QI1] [QI3] [QI4] StoreIndex indexes private class getters and nested objects, omits undefined, and emits IndexDiffs', () => {
    const stickies = store.getTable(StickyNote);
    const docs = store.getTable<DocRecord>('doc');

    const n1 = new StickyNote(stickies.createId('1'), 'A', 'yellow', 10, 'urgent');
    const n2 = new StickyNote(stickies.createId('2'), 'B', 'yellow', 50); // tag is undefined
    const n3 = new StickyNote(stickies.createId('3'), 'C', 'blue', 100, 'backlog');
    store.put([n1, n2, n3]);

    const byColor = stickies.createIndex((n) => n.getColor());
    const byTag = stickies.createIndex((n) => n.getTag());

    expect(byColor.read(undefined).get('yellow')).toEqual(new Set([n1.id, n2.id]));
    expect(byColor.read(undefined).get('blue')).toEqual(new Set([n3.id]));
    expect(byTag.read(undefined).get('urgent')).toEqual(new Set([n1.id]));
    expect(byTag.read(undefined).get(undefined as unknown as string)).toBeUndefined();

    // [QI4] Updating non-indexed field `text` keeps the exact same Map reference
    const mapBefore = byColor.read(undefined);
    store.update(n1.id, (n) => n.withText('A-edited'));
    expect(byColor.read(undefined)).toBe(mapBefore);

    // [QI3] Moving n2 from 'yellow' to 'pink' and deleting n3 updates buckets and emits IndexDiff
    const revBeforeMove = context.getRevision();
    store.update(n2.id, (n) => n.withColor('pink'));
    store.remove([n3.id]);

    expect(byColor.read(undefined).get('yellow')).toEqual(new Set([n1.id]));
    expect(byColor.read(undefined).get('pink')).toEqual(new Set([n2.id]));
    expect(byColor.read(undefined).has('blue')).toBe(false); // empty bucket dropped

    const diffs = byColor.getDiffSince(revBeforeMove);
    if (diffs === RESET_VALUE) {
      throw new Error('Expected incremental IndexDiff');
    }
    expect(diffs).toHaveLength(1);
    expect(diffs[0].get('yellow')).toEqual({ removed: new Set([n2.id]) });
    expect(diffs[0].get('pink')).toEqual({ added: new Set([n2.id]) });
    expect(diffs[0].get('blue')).toEqual({ removed: new Set([n3.id]) });

    // Nested plain-object property index without magic backslash strings
    const d1: DocRecord = {
      id: docs.createId('1'),
      type: 'doc',
      title: 'Doc 1',
      metadata: { sessionId: 's1', extras: { region: 'eu' } },
    };
    const d2: DocRecord = {
      id: docs.createId('2'),
      type: 'doc',
      title: 'Doc 2',
      metadata: {},
    };
    store.put([d1, d2]);

    const byRegion = docs.createIndex((d) => d.metadata.extras?.region);
    expect(byRegion.read(undefined).get('eu')).toEqual(new Set([d1.id]));
    expect(byRegion.read(undefined).size).toBe(1);
  });

  it('[QE1] [QE2] [QE4] [QE5] [QQ1] [QQ2] [QQ3] [QQ4] [QQ5] conditions agree with matches() and drive reactive queries', () => {
    const stickies = store.getTable(StickyNote);
    const byColor = stickies.createIndex((n) => n.getColor());
    const byX = stickies.createIndex((n) => n.getX());
    const byTag = stickies.createIndex((n) => n.getTag());

    const n1 = new StickyNote(stickies.createId('1'), 'N1', 'yellow', 50, 'todo');
    const n2 = new StickyNote(stickies.createId('2'), 'N2', 'yellow', 250, 'done');
    const n3 = new StickyNote(stickies.createId('3'), 'N3', 'blue', 300); // tag undefined
    store.put([n1, n2, n3]);

    // [QE1] `notEqualTo` excludes records where extracted value is `undefined`, matching the index
    const notDone = byTag.notEqualTo('done');
    expect(notDone.matches(n1)).toBe(true);
    expect(notDone.matches(n2)).toBe(false);
    expect(notDone.matches(n3)).toBe(false);
    expect(stickies.readRecords(notDone, undefined)).toEqual([n1]);

    // [QE2] [QE5] Combine equality, range and exclusion predicates.
    const rightYellowNotTodo = StoreCondition.and(
      byColor.equalTo('yellow'),
      byX.greaterThan(100),
      byTag.notEqualTo('todo')
    );
    expect(stickies.readRecords(rightYellowNotTodo, undefined)).toEqual([n2]);
    expect(stickies.readRecords(byColor.equalTo('pink'), undefined)).toBe(EMPTY_ARRAY);
    expect(stickies.readRecords(StoreCondition.all(), undefined)).toHaveLength(3);

    // [QQ2] Dynamic reactive query parameter with IEquatable query deduplication
    const minX = new WritableValue(context, 100);
    const activeColor = new WritableValue<NoteColor>(context, 'yellow');

    let queryBuildCount = 0;
    const matching = stickies.createQuery((reader) => {
      queryBuildCount++;
      return byColor.equalTo(activeColor.read(reader)).and(byX.greaterThan(minX.read(reader)));
    });

    expect(matching.readIds(undefined)).toEqual(new Set([n2.id]));
    expect(matching.readRecords(undefined)).toEqual([n2]);
    expect(matching.readFirstRecord(undefined)).toBe(n2);
    expect(matching.readCount(undefined)).toBe(1);
    expect(queryBuildCount).toBe(1);

    // [QQ3] [QQ4] Text edits replace matching records but preserve membership.
    const setBeforeTextEdit = matching.readIds(undefined);
    store.update(n2.id, (n) => n.withText('N2-renamed'));
    expect(matching.readIds(undefined)).toBe(setBeforeTextEdit);
    expect(matching.readRecords(undefined)[0].getText()).toBe('N2-renamed');

    // Changing reactive query threshold rebuilds with accurate CollectionDiff
    const revBeforeParam = context.getRevision();
    minX.set(0);
    expect(matching.readIds(undefined)).toEqual(new Set([n1.id, n2.id]));
    const idDiffs = matching.getIdHistory().getDiffSince(revBeforeParam);
    expect(idDiffs).toEqual([{ added: new Set([n1.id]) }]);

    // Equivalent conditions preserve the matching set even when their inputs change.
    const clampThreshold = new WritableValue(context, -10);
    const clampedQuery = stickies.createQuery((reader) =>
      byX.greaterThan(Math.max(0, clampThreshold.read(reader)))
    );
    const clampedSet1 = clampedQuery.readIds(undefined);
    clampThreshold.set(-5); // Math.max(0, -5) is still 0 -> StoreCondition.equals returns true!
    expect(clampedQuery.readIds(undefined)).toBe(clampedSet1);
    expect(queryBuildCount).toBe(2);
  });

  it('tracks empty buckets and matching records only when the caller supplies a reader', () => {
    const notes = store.getTable(StickyNote);
    const byColor = notes.createIndex((note) => note.getColor());
    const yellow = byColor.equalTo('yellow');
    const snapshots: string[][] = [];
    const counts: number[] = [];
    const first: (string | undefined)[] = [];
    const untracked = new ComputedValue(context, () => notes.readRecords(yellow, undefined));
    expect(untracked.read(undefined)).toBe(EMPTY_ARRAY);

    disposables.add(
      new Autorun(context, (reader) => {
        snapshots.push(notes.readRecords(yellow, reader).map((note) => note.getText()));
      })
    );
    disposables.add(
      new Autorun(context, (reader) => {
        counts.push(notes.readIds(yellow, reader).size);
      })
    );
    disposables.add(
      new Autorun(context, (reader) => {
        first.push(notes.readFirstRecord(yellow, reader)?.getText());
      })
    );
    const note = new StickyNote(notes.createId('1'), 'A', 'yellow', 0);
    const other = new StickyNote(notes.createId('2'), 'B', 'blue', 0);
    store.put([note, other]);
    store.put([other.withText('B2')]);
    store.put([note.withText('A2')]);
    store.remove([note.id]);
    expect(snapshots).toEqual([[], ['A'], ['A2'], []]);
    expect(first).toEqual([undefined, 'A', 'A2', undefined]);
    expect(counts).toEqual([0, 1, 0]);

    store.put([note]);
    expect(untracked.read(undefined)).toBe(EMPTY_ARRAY);
    expect(notes.readRecords(yellow, undefined)).toEqual([note]);
  });

  it('shares full-table reads and preserves membership across edits and unrelated writes', () => {
    const notes = store.getTable(StickyNote);
    const docs = store.getTable<DocRecord>('doc');
    const note = new StickyNote(notes.createId('1'), 'A', 'yellow', 0);
    store.put([note]);
    const ids = notes.readAllIds(undefined);
    const records = notes.readAllRecords(undefined);
    const all = StoreCondition.all<StickyNote>();
    expect(notes.readIds(all, undefined)).toBe(ids);
    expect(notes.readRecords(all, undefined)).toBe(records);
    expect(notes.readFirstRecord(all, undefined)).toBe(note);
    store.put([{ type: 'doc', id: docs.createId('1'), title: 'D', metadata: {} }]);
    expect(notes.readAllRecords(undefined)).toBe(records);
    const edited = note.withText('A2');
    store.put([edited]);
    expect(notes.readAllIds(undefined)).toBe(ids);
    expect(notes.readAllRecords(undefined)).toEqual([edited]);
    expect(records).toEqual([note]);
    store.remove([note.id]);
    expect(notes.readAllRecords(undefined)).toBe(EMPTY_ARRAY);
    expect(notes.readAllIds(undefined).size).toBe(0);
    expect(notes.readFirstRecord(all, undefined)).toBeUndefined();
  });

  it('rebuilds a dynamic selection when a filter is cleared and restores it on rollback', () => {
    const notes = store.getTable(StickyNote);
    const byColor = notes.createIndex((note) => note.getColor());
    const yellow = new StickyNote(notes.createId('1'), 'A', 'yellow', 0);
    const blue = new StickyNote(notes.createId('2'), 'B', 'blue', 0);
    store.put([yellow, blue]);
    const filter = new WritableValue<NoteColor | undefined>(context, 'yellow');
    const query = notes.createQuery((reader) => {
      const color = filter.read(reader);
      return color === undefined ? undefined : byColor.equalTo(color);
    });
    expect(query.readRecords(undefined)).toEqual([yellow]);
    const tx = store.beginTransaction();
    try {
      filter.set(undefined);
      expect(query.readCount(undefined)).toBe(2);
      expect(query.readIds(undefined)).toEqual(notes.readAllIds(undefined));
      store.remove([yellow.id]);
      expect(query.readRecords(undefined)).toEqual([blue]);
      expect(query.readFirstRecord(undefined)).toBe(blue);
      tx.abort();
    } finally {
      tx.dispose();
    }
    expect(query.readIds(undefined)).toEqual(new Set([yellow.id]));
    expect(query.readRecords(undefined)).toEqual([yellow]);
    expect(query.readCount(undefined)).toBe(1);
    expect(query.readFirstRecord(undefined)).toBe(yellow);
    expect(notes.readAllIds(undefined)).toEqual(new Set([yellow.id, blue.id]));
  });

  it('isolates count and first-record observers from unrelated changes to a fixed selection', () => {
    const notes = store.getTable(StickyNote);
    const byColor = notes.createIndex((note) => note.getColor());
    const query = notes.createQuery(byColor.equalTo('yellow'));
    const original = new StickyNote(notes.createId('1'), 'A', 'yellow', 0);
    const other = new StickyNote(notes.createId('2'), 'B', 'blue', 0);
    store.put([original, other]);
    const counts: number[] = [];
    const first: (StickyNote | undefined)[] = [];
    disposables.add(
      new Autorun(context, (reader) => {
        counts.push(query.readCount(reader));
      })
    );
    disposables.add(
      new Autorun(context, (reader) => {
        first.push(query.readFirstRecord(reader));
      })
    );

    const replacement = other.withColor('yellow');
    store.put([original.withColor('blue'), replacement]);
    expect(counts).toEqual([1]);
    expect(first).toEqual([original, replacement]);
    store.put([original]);
    store.put([original.withText('A2')]);
    expect(first).toEqual([original, replacement]);
    expect(counts).toEqual([1, 2]);
    expect(query.readFirstRecord(undefined)).toBe(query.readRecords(undefined)[0]);
  });

  it('rejects foreign indexes even when two stores share a context, record type and ID', () => {
    const other = disposables.add(new Store<TestRecord>(context));
    const a = store.getTable(StickyNote);
    const b = other.getTable(StickyNote);
    const id = a.createId('shared');
    const yellow = new StickyNote(id, 'A', 'yellow', 0);
    const blue = new StickyNote(id, 'B', 'blue', 0);
    store.put([yellow]);
    other.put([blue]);
    const foreign = a.createIndex((note) => note.getColor()).equalTo('yellow');
    const byColor = b.createIndex((note) => note.getColor());
    const local = byColor.equalTo('blue');
    expect(b.readRecords(local, undefined)).toEqual([blue]);
    expect(() => b.readRecords(foreign, undefined)).toThrow('different Store');
    expect(() => b.readIds(foreign, undefined)).toThrow('different Store');
    expect(() => b.readFirstRecord(foreign, undefined)).toThrow('different Store');
    expect(() => b.createQuery(foreign)).toThrow('different Store');
    const emptyFirst = byColor.equalTo('pink').and(foreign);
    expect(() => b.readRecords(emptyFirst, undefined)).toThrow('different Store');

    const useForeign = new WritableValue(context, false);
    const dynamic = b.createQuery((reader) => (useForeign.read(reader) ? foreign : local));
    expect(dynamic.readRecords(undefined)).toEqual([blue]);
    useForeign.set(true);
    expect(() => dynamic.readRecords(undefined)).toThrow('different Store');
    useForeign.set(false);
    expect(dynamic.readRecords(undefined)).toEqual([blue]);
  });

  it('[QH4] rebuilds StoreIndex and ids cleanly after reading inside a transaction that later rolls back', () => {
    const stickies = store.getTable(StickyNote);
    const n1 = new StickyNote(stickies.createId('1'), 'Base', 'yellow', 10);
    store.put([n1]);

    const stickyHistory = stickies.history();
    const byColor = stickies.createIndex((n) => n.getColor());

    const historyValues = [stickyHistory.read(undefined)];
    let storeVersionInsideAbortedTx = -1;

    const phantom = new StickyNote(stickies.createId('phantom'), 'Ghost', 'yellow', 20);
    const tx = store.beginTransaction();
    try {
      store.put([phantom]);
      // Read index, ids, and history MID-TRANSACTION before aborting!
      historyValues.push(stickyHistory.read(undefined));
      expect(stickies.readAllIds(undefined)).toEqual(new Set([n1.id, phantom.id]));
      expect(byColor.read(undefined).get('yellow')).toEqual(new Set([n1.id, phantom.id]));
      storeVersionInsideAbortedTx = store.getHistory().read(undefined);
      tx.abort();
    } finally {
      tx.dispose();
    }

    expect(store.readHas(phantom.id, undefined)).toBe(false);

    // Next committed put lands `store.getHistory().read(undefined)` on the exact counter seen inside
    // the aborted transaction, verifying that `stickyHistory`'s strictly monotonic counter prevents
    // stale caches (`QH4`)!
    const real = new StickyNote(stickies.createId('real'), 'Real', 'blue', 30);
    store.put([real]);
    expect(store.getHistory().read(undefined)).toBe(storeVersionInsideAbortedTx);

    historyValues.push(stickyHistory.read(undefined));
    expect(historyValues[1]).toBeGreaterThan(historyValues[0]);
    expect(historyValues[2]).toBeGreaterThan(historyValues[1]);

    expect(stickies.readAllIds(undefined)).toEqual(new Set([n1.id, real.id]));
    expect(byColor.read(undefined).get('yellow')).toEqual(new Set([n1.id]));
    expect(byColor.read(undefined).get('blue')).toEqual(new Set([real.id]));

    // Subsequent incremental updates continue working after the reset rebuild
    const real2 = new StickyNote(stickies.createId('real2'), 'Real2', 'blue', 40);
    store.put([real2]);
    expect(stickies.readAllIds(undefined)).toEqual(new Set([n1.id, real.id, real2.id]));
    expect(byColor.read(undefined).get('blue')).toEqual(new Set([real.id, real2.id]));
    expect(stickies.readIds(byColor.equalTo('blue'), undefined)).toEqual(new Set([real.id, real2.id]));
  });
});
