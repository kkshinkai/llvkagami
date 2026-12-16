import {
  EMPTY_ARRAY,
  EqualityComparer,
  IncrementalContext,
  RESET_VALUE,
  WritableValue,
  type IEquatable,
} from '@llvkagami/incremental-value';
import { DisposableStore } from '@llvkagami/lifecycle';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Store,
  StoreQuery,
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

describe('StoreTable: history, StoreIndex, StoreQuery, ids, records, record, exec (QH, QI, QQ, QE)', () => {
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
    const stickies = store.table(StickyNote, {
      isEqual: EqualityComparer.forEquatable(),
    });
    const docs = store.table<DocRecord>('doc');

    expect(store.table(StickyNote)).toBe(stickies);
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
    const stickies = store.table(StickyNote);
    const docs = store.table<DocRecord>('doc');

    const n1 = new StickyNote(stickies.createId('1'), 'A', 'yellow', 10, 'urgent');
    const n2 = new StickyNote(stickies.createId('2'), 'B', 'yellow', 50); // tag is undefined
    const n3 = new StickyNote(stickies.createId('3'), 'C', 'blue', 100, 'backlog');
    store.put([n1, n2, n3]);

    const byColor = stickies.index((n) => n.getColor());
    const byTag = stickies.index((n) => n.getTag());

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

    const byRegion = docs.index((d) => d.metadata.extras?.region);
    expect(byRegion.read(undefined).get('eu')).toEqual(new Set([d1.id]));
    expect(byRegion.read(undefined).size).toBe(1);
  });

  it('[QE1] [QE2] [QE4] [QE5] [QQ1] [QQ2] [QQ3] [QQ4] [QQ5] StoreQuery eq/neq/gt/and agrees with matches() and drives reactive queries', () => {
    const stickies = store.table(StickyNote);
    const byColor = stickies.index((n) => n.getColor());
    const byX = stickies.index((n) => n.getX());
    const byTag = stickies.index((n) => n.getTag());

    const n1 = new StickyNote(stickies.createId('1'), 'N1', 'yellow', 50, 'todo');
    const n2 = new StickyNote(stickies.createId('2'), 'N2', 'yellow', 250, 'done');
    const n3 = new StickyNote(stickies.createId('3'), 'N3', 'blue', 300); // tag undefined
    store.put([n1, n2, n3]);

    // [QE1] `neq` excludes records where extracted value is `undefined`, matching the index
    const notDoneQuery = byTag.neq('done');
    expect(notDoneQuery.matches(n1)).toBe(true);
    expect(notDoneQuery.matches(n2)).toBe(false);
    expect(notDoneQuery.matches(n3)).toBe(false);
    expect(stickies.exec(notDoneQuery)).toEqual([n1]);

    // [QE2] [QE5] Conjunctive `and` query combining eq + gt + neq
    const rightYellowNotTodo = StoreQuery.and(
      byColor.eq('yellow'),
      byX.gt(100),
      byTag.neq('todo')
    );
    expect(stickies.exec(rightYellowNotTodo)).toEqual([n2]);
    expect(stickies.exec(byColor.eq('pink'))).toBe(EMPTY_ARRAY);
    expect(stickies.exec(StoreQuery.all())).toHaveLength(3);

    // [QQ2] Dynamic reactive query parameter with IEquatable query deduplication
    const minX = new WritableValue(context, 100);
    const activeColor = new WritableValue<NoteColor>(context, 'yellow');

    let queryBuildCount = 0;
    const matchingIds = stickies.ids((reader) => {
      queryBuildCount++;
      return byColor.eq(activeColor.read(reader)).and(byX.gt(minX.read(reader)));
    });
    const matchingRecords = stickies.records((reader) =>
      byColor.eq(activeColor.read(reader)).and(byX.gt(minX.read(reader)))
    );
    const firstRecord = stickies.record((reader) => byColor.eq(activeColor.read(reader)));

    expect(matchingIds.read(undefined)).toEqual(new Set([n2.id]));
    expect(matchingRecords.read(undefined)).toEqual([n2]);
    expect(firstRecord.read(undefined)?.getColor()).toBe('yellow');

    // Updating non-indexed `text` on matching record n2 keeps `matchingIds` Set reference unchanged
    // ([QQ3]) while updating `matchingRecords` array with the updated StickyNote ([QQ4])!
    const setBeforeTextEdit = matchingIds.read(undefined);
    store.update(n2.id, (n) => n.withText('N2-renamed'));
    expect(matchingIds.read(undefined)).toBe(setBeforeTextEdit);
    expect(matchingRecords.read(undefined)[0].getText()).toBe('N2-renamed');

    // Changing reactive query threshold rebuilds with accurate CollectionDiff
    const revBeforeParam = context.getRevision();
    minX.set(0);
    expect(matchingIds.read(undefined)).toEqual(new Set([n1.id, n2.id]));
    const idDiffs = matchingIds.getDiffSince(revBeforeParam);
    expect(idDiffs).toEqual([{ added: new Set([n1.id]) }]);

    // IEquatable query deduplication: if a computed intermediate produces an equivalent StoreQuery,
    // downstream `ids` does not rebuild unnecessarily
    const clampThreshold = new WritableValue(context, -10);
    const clampedQueryIds = stickies.ids((reader) =>
      byX.gt(Math.max(0, clampThreshold.read(reader)))
    );
    const clampedSet1 = clampedQueryIds.read(undefined);
    clampThreshold.set(-5); // Math.max(0, -5) is still 0 -> StoreQuery.equals returns true!
    expect(clampedQueryIds.read(undefined)).toBe(clampedSet1);
    expect(queryBuildCount).toBeGreaterThan(0);
  });

  it('[QH4] rebuilds StoreIndex and ids cleanly after reading inside a transaction that later rolls back', () => {
    const stickies = store.table(StickyNote);
    const n1 = new StickyNote(stickies.createId('1'), 'Base', 'yellow', 10);
    store.put([n1]);

    const stickyHistory = stickies.history();
    const allIds = stickies.ids();
    const byColor = stickies.index((n) => n.getColor());

    const historyValues = [stickyHistory.read(undefined)];
    let storeVersionInsideAbortedTx = -1;

    const phantom = new StickyNote(stickies.createId('phantom'), 'Ghost', 'yellow', 20);
    const tx = store.beginTransaction();
    try {
      store.put([phantom]);
      // Read index, ids, and history MID-TRANSACTION before aborting!
      historyValues.push(stickyHistory.read(undefined));
      expect(allIds.read(undefined)).toEqual(new Set([n1.id, phantom.id]));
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

    expect(allIds.read(undefined)).toEqual(new Set([n1.id, real.id]));
    expect(byColor.read(undefined).get('yellow')).toEqual(new Set([n1.id]));
    expect(byColor.read(undefined).get('blue')).toEqual(new Set([real.id]));

    // Subsequent incremental updates continue working after the reset rebuild
    const real2 = new StickyNote(stickies.createId('real2'), 'Real2', 'blue', 40);
    store.put([real2]);
    expect(allIds.read(undefined)).toEqual(new Set([n1.id, real.id, real2.id]));
    expect(byColor.read(undefined).get('blue')).toEqual(new Set([real.id, real2.id]));
    expect(vi.isMockFunction(stickies.exec)).toBe(false);
  });
});
