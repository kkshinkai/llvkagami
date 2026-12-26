import {
  Autorun,
  ComputedValue,
  EqualityComparer,
  IncrementalContext,
  WritableValue,
  type IEquatable,
} from '@llvkagami/incremental-value';
import { DisposableStore } from '@llvkagami/lifecycle';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isRecord,
  Store,
  type HistoryEntry,
  type IRecord,
  type RecordId,
  type StoreQuery,
} from '../src/index.js';

class StickyNote implements IRecord<'sticky', RecordId<StickyNote>>, IEquatable<StickyNote> {
  public static readonly type = 'sticky' as const;
  public readonly type = StickyNote.type;
  public readonly id: RecordId<StickyNote>;
  private readonly _text: string;
  private readonly _x: number;
  private readonly _y: number;

  public constructor(id: RecordId<StickyNote>, text: string, x: number, y: number) {
    this.id = id;
    this._text = text;
    this._x = x;
    this._y = y;
  }

  public getText(): string {
    return this._text;
  }

  public getX(): number {
    return this._x;
  }

  public getY(): number {
    return this._y;
  }

  public withText(text: string): StickyNote {
    return new StickyNote(this.id, text, this._x, this._y);
  }

  public withPosition(x: number, y: number): StickyNote {
    return new StickyNote(this.id, this._text, x, y);
  }

  public equals(other: StickyNote): boolean {
    return (
      this.id === other.id &&
      this._text === other._text &&
      this._x === other._x &&
      this._y === other._y
    );
  }
}

class Arrow implements IRecord<'arrow', RecordId<Arrow>>, IEquatable<Arrow> {
  public static readonly type = 'arrow' as const;
  public readonly type = Arrow.type;
  public readonly id: RecordId<Arrow>;
  private readonly _fromId: RecordId<StickyNote>;
  private readonly _toId: RecordId<StickyNote>;

  public constructor(
    id: RecordId<Arrow>,
    fromId: RecordId<StickyNote>,
    toId: RecordId<StickyNote>
  ) {
    this.id = id;
    this._fromId = fromId;
    this._toId = toId;
  }

  public getFromId(): RecordId<StickyNote> {
    return this._fromId;
  }

  public getToId(): RecordId<StickyNote> {
    return this._toId;
  }

  public equals(other: Arrow): boolean {
    return (
      this.id === other.id &&
      this._fromId === other._fromId &&
      this._toId === other._toId
    );
  }
}

interface GridConfig extends IRecord<'grid_config', RecordId<GridConfig>> {
  readonly cellSize: number;
  readonly snapEnabled: boolean;
}

type BoardRecord = StickyNote | Arrow | GridConfig;

describe('Records & IDs (R, RT)', () => {
  it('[R1] isRecord checks for non-null objects with string id and type', () => {
    const noteId = Store.createId(StickyNote, 'n1');
    const note = new StickyNote(noteId, 'Hello', 10, 20);
    const plain: GridConfig = {
      id: Store.createId<GridConfig>('grid_config', 'default'),
      type: 'grid_config',
      cellSize: 20,
      snapEnabled: true,
    };

    expect(isRecord(note)).toBe(true);
    expect(isRecord(plain)).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord(undefined)).toBe(false);
    expect(isRecord('sticky:1')).toBe(false);
    expect(isRecord(42)).toBe(false);
    expect(isRecord({})).toBe(false);
    expect(isRecord({ id: 'sticky:1' })).toBe(false);
    expect(isRecord({ type: 'sticky' })).toBe(false);
    expect(isRecord({ id: 123, type: 'sticky' })).toBe(false);
  });

  it('[R2] [RT5] Store.createId, isId, and parseId support both RecordClass and string type', () => {
    const generatedId = Store.createId(StickyNote);
    expect(Store.isId(StickyNote, generatedId)).toBe(true);
    expect(Store.isId(Arrow, generatedId)).toBe(false);
    expect(Store.isId(StickyNote, undefined)).toBe(false);
    expect(Store.parseId(StickyNote, generatedId).length).toBeGreaterThan(0);

    const customId = Store.createId(StickyNote, 'welcome');
    expect(customId).toBe('sticky:welcome');
    expect(Store.parseId(StickyNote, customId)).toBe('welcome');

    const gridId = Store.createId<GridConfig>('grid_config', 'main');
    expect(gridId).toBe('grid_config:main');
    expect(Store.isId<GridConfig>('grid_config', gridId)).toBe(true);
    expect(Store.parseId<GridConfig>('grid_config', gridId)).toBe('main');

    expect(() => Store.parseId(Arrow, customId as unknown as RecordId<Arrow>)).toThrow(
      'does not belong to record type "arrow"'
    );
  });
});

describe('Store: reading, writing, transactions, and caches (S, CC)', () => {
  let context: IncrementalContext;
  let store: Store<BoardRecord>;
  let disposables: DisposableStore;

  beforeEach(() => {
    context = new IncrementalContext();
    store = new Store<BoardRecord>(context);
    disposables = new DisposableStore();
    disposables.add(store);
  });

  afterEach(() => {
    disposables.dispose();
  });

  it('[S1] [S2] coexists with immutable classes and plain objects without freezing or wrapping', () => {
    expect(store.readAllRecords(undefined)).toEqual([]);

    const noteId = Store.createId(StickyNote, '1');
    const note = new StickyNote(noteId, 'First', 100, 200);
    const grid: GridConfig = {
      id: Store.createId<GridConfig>('grid_config', 'main'),
      type: 'grid_config',
      cellSize: 20,
      snapEnabled: true,
    };

    const seeded = disposables.add(
      new Store<BoardRecord>(context, { initialRecords: [note, grid] })
    );
    expect(seeded.readAllRecords(undefined)).toEqual([note, grid]);
    // Direct instance identity preserved (no wrapper envelope, no Object.freeze forced)
    expect(seeded.read(noteId, undefined)).toBe(note);
    expect(seeded.read(noteId, undefined) instanceof StickyNote).toBe(true);
    expect(Object.isFrozen(seeded.read(noteId, undefined))).toBe(false);
    expect(seeded.read(grid.id, undefined)).toBe(grid);
  });

  it('[S2] [S3] [S4] [S5] put, update, remove, clear, and explicit per-table EqualityComparer deduplication', () => {
    const stickies = store.getTable(StickyNote, {
      isEqual: EqualityComparer.forEquatable(),
    });
    expect(() =>
      store.getTable(StickyNote, { isEqual: (a, b) => a.id === b.id })
    ).toThrow('already configured with a different isEqual comparer');

    const id1 = stickies.createId('1');
    const id2 = stickies.createId('2');
    const n1 = new StickyNote(id1, 'A', 0, 0);
    const n2 = new StickyNote(id2, 'B', 10, 10);

    const changes: HistoryEntry<BoardRecord>[] = [];
    disposables.add(store.onDidChange((entry) => changes.push(entry)));

    store.put([n1, n2]);
    expect(changes).toHaveLength(1);
    expect(store.read(id1, undefined)).toBe(n1);
    expect(store.readHas(id2, undefined)).toBe(true);

    // Putting an identical reference or an equal StickyNote on a table configured with
    // `EqualityComparer.forEquatable()` is a complete no-op (S3)
    store.put([n1, new StickyNote(id1, 'A', 0, 0)]);
    expect(changes).toHaveLength(1);
    expect(store.read(id1, undefined)).toBe(n1);

    // Without table-level `isEqual`, Arrow defaults to strict reference equality
    const arrows = store.getTable(Arrow);
    const arrowId = arrows.createId('a1');
    const a1 = new Arrow(arrowId, id1, id2);
    const a1Clone = new Arrow(arrowId, id1, id2);
    store.put([a1]);
    expect(changes).toHaveLength(2);
    store.put([a1Clone]);
    expect(changes).toHaveLength(3);
    expect(store.read(arrowId, undefined)).toBe(a1Clone);

    // update returns true for existing records and false for missing records without logging
    const errorSpy = vi.spyOn(console, 'error');
    expect(store.update(stickies.createId('missing'), (n) => n)).toBe(false);
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();

    expect(store.update(id1, (n) => n.withText('A2'))).toBe(true);
    expect(store.read(id1, undefined)?.getText()).toBe('A2');
    expect(changes).toHaveLength(4);

    // Removing missing ID produces no history entry (S5)
    store.remove([stickies.createId('missing')]);
    expect(changes).toHaveLength(4);

    store.remove([id1]);
    expect(store.readHas(id1, undefined)).toBe(false);
    expect(store.readHas(id2, undefined)).toBe(true);
    expect(changes).toHaveLength(5);

    store.clear();
    expect(store.readAllRecords(undefined)).toEqual([]);
    expect(changes).toHaveLength(6);
  });

  it('[S6] [S11] tracked read(id, reader) vs untracked read(id, undefined), and non-capturing put/remove', () => {
    const stickies = store.getTable(StickyNote);
    const id1 = stickies.createId('1');
    const id2 = stickies.createId('2');
    store.put([new StickyNote(id1, 'One', 0, 0), new StickyNote(id2, 'Two', 0, 0)]);

    const trackedTexts: (string | undefined)[] = [];
    let untrackedRuns = 0;

    disposables.add(
      new Autorun(context, (reader) => {
        trackedTexts.push(store.read(id1, reader)?.getText());
      })
    );
    disposables.add(
      new Autorun(context, () => {
        untrackedRuns++;
        void store.read(id1, undefined);
        void store.readHas(id1, undefined);
        void store.readAllRecords(undefined);
      })
    );

    // Updating id2 does not trigger reader of id1
    store.update(id2, (n) => n.withText('Two-updated'));
    expect(trackedTexts).toEqual(['One']);
    expect(untrackedRuns).toBe(1);

    store.update(id1, (n) => n.withText('One-updated'));
    expect(trackedTexts).toEqual(['One', 'One-updated']);
    expect(untrackedRuns).toBe(1);

    // A reaction that writes to the store via put/remove does not capture unrelated changes (S11)
    let writerRuns = 0;
    disposables.add(
      new Autorun(context, () => {
        writerRuns++;
        store.put([new StickyNote(id1, `Written-${writerRuns}`, 0, 0)]);
      })
    );
    store.update(id2, (n) => n.withText('Two-again'));
    expect(writerRuns).toBe(1);
  });

  it('[S12] folds repeated IDs within a single put call', () => {
    const stickies = store.getTable(StickyNote, {
      isEqual: EqualityComparer.forEquatable(),
    });
    const id1 = stickies.createId('1');
    const id2 = stickies.createId('2');
    const initial1 = new StickyNote(id1, 'Start', 0, 0);
    store.put([initial1]);

    const recorded: HistoryEntry<BoardRecord>[] = [];
    disposables.add(store._addHistoryInterceptor((entry) => recorded.push(entry)));
    const afterChange = vi.fn();
    disposables.add(stickies.onAfterChange(afterChange));

    // Repeated updates in one put record a single update from pre-put record to final record
    store.put([initial1.withText('Middle'), initial1.withText('End')]);
    expect(recorded).toHaveLength(1);
    expect(recorded[0].changes.updated[id1][0]).toBe(initial1);
    expect((recorded[0].changes.updated[id1][1] as StickyNote).getText()).toBe('End');

    // Created then updated in one put records a single addition
    store.put([new StickyNote(id2, 'Draft', 0, 0), new StickyNote(id2, 'Final', 5, 5)]);
    expect(recorded).toHaveLength(2);
    expect((recorded[1].changes.added[id2] as StickyNote).getText()).toBe('Final');
    expect(recorded[1].changes.updated).toEqual({});

    // Changed and changed back to a table-equal value within one put records nothing
    const current1 = store.read(id1, undefined)!;
    afterChange.mockClear();
    store.put([current1.withText('Transient'), new StickyNote(id1, 'End', 0, 0)]);
    expect(recorded).toHaveLength(2);
    expect(afterChange).not.toHaveBeenCalled();
    expect(store.read(id1, undefined)).toBe(current1);
  });

  it('supports nested StoreTransaction independent savepoint rollback of data and after* hooks', () => {
    const stickies = store.getTable(StickyNote);
    const idOuter = stickies.createId('outer');
    const idInnerRolledBack = stickies.createId('inner_aborted');
    const idInnerCommitted = stickies.createId('inner_committed');

    const afterCreatedIds: string[] = [];
    disposables.add(stickies.onAfterCreate((note) => afterCreatedIds.push(note.id)));

    const changeEntries: HistoryEntry<BoardRecord>[] = [];
    disposables.add(store.onDidChange((entry) => changeEntries.push(entry)));

    const outerTx = store.beginTransaction();
    try {
      store.put([new StickyNote(idOuter, 'Outer', 0, 0)]);

      // Inner transaction #1 rolls back via dispose() without commit()
      const innerAborted = store.beginTransaction();
      try {
        store.put([new StickyNote(idInnerRolledBack, 'RolledBack', 10, 10)]);
        store.update(idOuter, (n) => n.withText('CorruptedByInner'));
        expect(store.readHas(idInnerRolledBack, undefined)).toBe(true);
      } finally {
        innerAborted.dispose();
      }

      expect(store.readHas(idInnerRolledBack, undefined)).toBe(false);
      expect(store.read(idOuter, undefined)?.getText()).toBe('Outer');

      // Inner transaction #2 commits into outerTx
      const innerCommitted = store.beginTransaction();
      try {
        store.put([new StickyNote(idInnerCommitted, 'Kept', 20, 20)]);
        innerCommitted.commit();
      } finally {
        innerCommitted.dispose();
      }

      // No after* or onDidChange fired yet before outerTx commits
      expect(afterCreatedIds).toEqual([]);
      expect(changeEntries).toEqual([]);

      outerTx.commit();
    } finally {
      outerTx.dispose();
    }

    expect(afterCreatedIds).toEqual([idOuter, idInnerCommitted]);
    expect(changeEntries).toHaveLength(1);
    expect(Object.keys(changeEntries[0].changes.added)).toEqual([idOuter, idInnerCommitted]);
  });

  it('keeps outgoing arrows stable when another note gains an arrow', () => {
    const notes = store.getTable(StickyNote);
    const arrows = store.getTable(Arrow);
    const bySource = arrows.createIndex((arrow) => arrow.getFromId());
    const byTarget = arrows.createIndex((arrow) => arrow.getToId());
    const a = new StickyNote(notes.createId('a'), 'Idea', 0, 0);
    const b = new StickyNote(notes.createId('b'), 'Plan', 300, 0);
    const c = new StickyNote(notes.createId('c'), 'Research', 0, 200);
    const ab = new Arrow(arrows.createId('ab'), a.id, b.id);
    const ac = new Arrow(arrows.createId('ac'), a.id, c.id);
    const bc = new Arrow(arrows.createId('bc'), b.id, c.id);
    store.put([a, b, c, ab, ac]);

    const between = bySource.equalTo(a.id).and(byTarget.equalTo(b.id));
    expect(arrows.readRecords(between, undefined)).toEqual([ab]);
    expect(arrows.readFirstRecord(between, undefined)).toBe(ab);

    const selectedId = new WritableValue(context, a.id);
    const outgoing: StoreQuery<Arrow> = arrows.createQuery((reader) =>
      bySource.equalTo(selectedId.read(reader))
    );
    const renders: (readonly Arrow[])[] = [];
    disposables.add(
      new Autorun(context, (reader) => {
        renders.push(outgoing.readRecords(reader));
      })
    );
    expect(new Set(renders[0])).toEqual(new Set([ab, ac]));
    expect(outgoing.readCount(undefined)).toBe(2);

    store.put([bc]);
    expect(renders).toHaveLength(1);
    expect(outgoing.readRecords(undefined)).toBe(renders[0]);

    store.remove([ac.id]);
    expect(renders[1]).toEqual([ab]);
    selectedId.set(b.id);
    expect(renders[2]).toEqual([bc]);
    expect(outgoing.readFirstRecord(undefined)).toBe(bc);
    expect(outgoing.readIds(undefined)).toEqual(new Set([bc.id]));
    selectedId.set(c.id);
    expect(renders[3]).toEqual([]);
    expect(outgoing.readFirstRecord(undefined)).toBeUndefined();
    expect(outgoing.readCount(undefined)).toBe(0);
  });

  it('[CC1] [CC2] [CC3] [CC5] [CC6] createComputedCache and createCache handle cross-record reads and delete/recreate', () => {
    const stickies = store.getTable(StickyNote);
    const arrows = store.getTable(Arrow);

    const n1Id = stickies.createId('n1');
    const n2Id = stickies.createId('n2');
    const a1Id = arrows.createId('a1');

    store.put([
      new StickyNote(n1Id, 'Source', 10, 20),
      new StickyNote(n2Id, 'Target', 110, 220),
    ]);

    // Cache on Arrow that also reactively reads endpoint StickyNotes via `reader`!
    const vectorDerive = vi.fn((arrow: Arrow, reader) => {
      const from = store.read(arrow.getFromId(), reader);
      const to = store.read(arrow.getToId(), reader);
      if (from === undefined || to === undefined) {
        return undefined;
      }
      return { dx: to.getX() - from.getX(), dy: to.getY() - from.getY() };
    });

    const vectorCache = arrows.createComputedCache('arrowVector', vectorDerive, {
      areResultsEqual: (a, b) => a.dx === b.dx && a.dy === b.dy,
    });

    expect(vectorCache.read(a1Id, undefined)).toBeUndefined();
    expect(vectorDerive).not.toHaveBeenCalled();

    // Observe `vectorCache.read(a1Id, reader)` BEFORE `a1Id` exists
    const observedVectors: ({ dx: number; dy: number } | undefined)[] = [];
    disposables.add(
      new Autorun(context, (reader) => {
        observedVectors.push(vectorCache.read(a1Id, reader));
      })
    );
    expect(observedVectors).toEqual([undefined]);

    // Insert arrow -> Autorun wakes up
    store.put([new Arrow(a1Id, n1Id, n2Id)]);
    expect(observedVectors).toEqual([undefined, { dx: 100, dy: 200 }]);
    const cachedRef = vectorCache.read(a1Id, undefined);
    expect(vectorCache.read(a1Id, undefined)).toBe(cachedRef);
    expect(vectorDerive).toHaveBeenCalledTimes(1);

    // Move both endpoints by equal offset (+5, +5): dx/dy unchanged -> areResultsEqual keeps reference!
    const tx = store.beginTransaction();
    try {
      store.update(n1Id, (n) => n.withPosition(15, 25));
      store.update(n2Id, (n) => n.withPosition(115, 225));
      tx.commit();
    } finally {
      tx.dispose();
    }
    expect(vectorDerive).toHaveBeenCalledTimes(2);
    expect(vectorCache.read(a1Id, undefined)).toBe(cachedRef);
    expect(observedVectors).toHaveLength(2);

    // Move target note -> vector updates
    store.update(n2Id, (n) => n.withPosition(215, 225));
    expect(observedVectors).toEqual([undefined, { dx: 100, dy: 200 }, { dx: 200, dy: 200 }]);

    // [CC3] areRecordsEqual skips derive when non-relevant fields change
    const deriveArgs: unknown[] = [];
    const equalArgs: unknown[] = [];
    const optionalSubtitleCache = stickies.createComputedCache(
      'subtitle',
      (note) => {
        deriveArgs.push(note);
        return note.getText().includes(':') ? note.getText().split(':')[1] : undefined;
      },
      {
        areRecordsEqual: (a, b) => {
          equalArgs.push(a, b);
          return a.getText() === b.getText();
        },
      }
    );

    const seenSubtitles: (string | undefined)[] = [];
    const subtitleView = new ComputedValue(context, (reader) =>
      optionalSubtitleCache.read(n1Id, reader)
    );
    disposables.add(
      new Autorun(context, (reader) => {
        seenSubtitles.push(subtitleView.read(reader));
      })
    );
    expect(seenSubtitles).toEqual([undefined]);
    expect(deriveArgs).toHaveLength(1);

    // Position change is ignored by areRecordsEqual
    store.update(n1Id, (n) => n.withPosition(500, 500));
    expect(deriveArgs).toHaveLength(1);

    // [CC6] Delete n1Id (whose derived subtitle was `undefined`) and recreate with subtitle `'sub'`:
    // neither derive nor areRecordsEqual ever sees UNINITIALIZED, and reader wakes up on recreation!
    store.remove([n1Id]);
    store.put([new StickyNote(n1Id, 'Title:sub', 0, 0)]);
    expect(seenSubtitles.at(-1)).toBe('sub');
    for (const arg of [...deriveArgs, ...equalArgs]) {
      expect(arg instanceof StickyNote).toBe(true);
    }
  });
});
