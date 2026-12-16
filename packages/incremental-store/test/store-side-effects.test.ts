import {
  Autorun,
  EqualityComparer,
  IncrementalContext,
  type IEquatable,
} from '@llvkagami/incremental-value';
import { DisposableStore } from '@llvkagami/lifecycle';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Store,
  type ChangeSource,
  type HistoryEntry,
  type IRecord,
  type RecordId,
} from '../src/index.js';

class StickyNote implements IRecord<'sticky', RecordId<StickyNote>>, IEquatable<StickyNote> {
  public static readonly type = 'sticky' as const;
  public readonly type = StickyNote.type;
  public readonly id: RecordId<StickyNote>;
  private readonly _text: string;
  private readonly _x: number;
  private readonly _y: number;
  private readonly _locked: boolean;

  public constructor(
    id: RecordId<StickyNote>,
    text: string,
    x: number,
    y: number,
    locked = false
  ) {
    this.id = id;
    this._text = text;
    this._x = x;
    this._y = y;
    this._locked = locked;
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

  public isLocked(): boolean {
    return this._locked;
  }

  public withText(text: string): StickyNote {
    return new StickyNote(this.id, text, this._x, this._y, this._locked);
  }

  public withPosition(x: number, y: number): StickyNote {
    return new StickyNote(this.id, this._text, x, y, this._locked);
  }

  public equals(other: StickyNote): boolean {
    return (
      this.id === other.id &&
      this._text === other._text &&
      this._x === other._x &&
      this._y === other._y &&
      this._locked === other._locked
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

describe('Store side effects & atomic transaction semantics (SE, AO)', () => {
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

  it('runs end-to-end Mini Sticky-Note + Arrow Board grid snapping and cascade deletion', () => {
    const stickies = store.table(StickyNote);
    const arrows = store.table(Arrow);
    const gridTable = store.table<GridConfig>('grid_config');

    const gridId = gridTable.createId('default');
    store.put([{ id: gridId, type: 'grid_config', cellSize: 20, snapEnabled: true }]);

    const arrowsByFrom = arrows.index((a) => a.getFromId());
    const arrowsByTo = arrows.index((a) => a.getToId());

    const snapNote = (note: StickyNote): StickyNote => {
      const cfg = store.read(gridId, undefined);
      if (cfg === undefined || !cfg.snapEnabled) {
        return note;
      }
      const snappedX = Math.round(note.getX() / cfg.cellSize) * cfg.cellSize;
      const snappedY = Math.round(note.getY() / cfg.cellSize) * cfg.cellSize;
      if (snappedX === note.getX() && snappedY === note.getY()) {
        return note;
      }
      return note.withPosition(snappedX, snappedY);
    };

    disposables.add(
      stickies.onBeforeCreate((note, source) => (source === 'user' ? snapNote(note) : note))
    );
    disposables.add(
      stickies.onBeforeChange((_prev, next, source) => (source === 'user' ? snapNote(next) : next))
    );
    disposables.add(
      stickies.onAfterDelete((deletedNote) => {
        const outgoing = arrowsByFrom.read(undefined).get(deletedNote.id);
        const incoming = arrowsByTo.read(undefined).get(deletedNote.id);
        const toRemove: RecordId<Arrow>[] = [];
        if (outgoing !== undefined) {
          toRemove.push(...outgoing);
        }
        if (incoming !== undefined) {
          toRemove.push(...incoming);
        }
        if (toRemove.length > 0) {
          store.remove(toRemove);
        }
      })
    );

    const n1Id = stickies.createId('1');
    const n2Id = stickies.createId('2');
    const a1Id = arrows.createId('1');

    store.put([
      new StickyNote(n1Id, 'Todo', 13, 27),
      new StickyNote(n2Id, 'Done', 108, 194),
      new Arrow(a1Id, n1Id, n2Id),
    ]);

    expect(store.read(n1Id, undefined)?.getX()).toBe(20);
    expect(store.read(n1Id, undefined)?.getY()).toBe(20);
    expect(store.read(n2Id, undefined)?.getX()).toBe(100);
    expect(store.read(n2Id, undefined)?.getY()).toBe(200);
    expect(store.readHas(a1Id, undefined)).toBe(true);

    // Deleting n1 cascades and removes connected arrow a1 inside the same transaction!
    const historyEvents: HistoryEntry<BoardRecord>[] = [];
    disposables.add(store.onDidChange((e) => historyEvents.push(e)));

    store.remove([n1Id]);
    expect(store.readHas(n1Id, undefined)).toBe(false);
    expect(store.readHas(a1Id, undefined)).toBe(false);
    expect(historyEvents).toHaveLength(1);
    expect(Object.keys(historyEvents[0].changes.removed).sort()).toEqual([a1Id, n1Id].sort());
  });

  it('[SE1] [SE2] [SE3] [SE4] chains before* handlers, blocks updates/deletes, and isolates mid-dispatch edits', () => {
    const stickies = store.table(StickyNote);
    const id1 = stickies.createId('1');
    const id2 = stickies.createId('2');

    disposables.add(stickies.onBeforeCreate((n) => n.withPosition(n.getX() + 10, n.getY())));
    disposables.add(stickies.onBeforeCreate((n) => n.withPosition(n.getX() * 2, n.getY())));

    store.put([new StickyNote(id1, 'Note 1', 5, 0, true), new StickyNote(id2, 'Note 2', 0, 0)]);
    expect(store.read(id1, undefined)?.getX()).toBe(30); // (5 + 10) * 2

    // beforeChange returning prev blocks update completely
    disposables.add(stickies.onBeforeChange((prev, next) => (prev.isLocked() ? prev : next)));
    const onChangeSpy = vi.fn();
    disposables.add(store.onDidChange(onChangeSpy));

    store.update(id1, (n) => n.withText('Blocked'));
    expect(store.read(id1, undefined)?.getText()).toBe('Note 1');
    expect(onChangeSpy).not.toHaveBeenCalled();

    // beforeDelete returning false blocks only locked notes
    disposables.add(
      stickies.onBeforeDelete((note) => {
        if (note.isLocked()) {
          return false;
        }
        return undefined;
      })
    );
    store.remove([id1, id2]);
    expect(store.readHas(id1, undefined)).toBe(true);
    expect(store.readHas(id2, undefined)).toBe(false);

    // [SE1] Copy-on-write snapshot isolation during dispatch
    const calls: string[] = [];
    let subB = AbstractDisposablePlaceholder;
    const subA = stickies.onAfterCreate(() => {
      calls.push('A');
      subA.dispose();
      subB.dispose();
      disposables.add(stickies.onAfterCreate(() => calls.push('C')));
    });
    subB = stickies.onAfterCreate(() => calls.push('B'));

    store.put([new StickyNote(stickies.createId('3'), 'N3', 0, 0)]);
    expect(calls).toEqual(['A', 'B']);

    store.put([new StickyNote(stickies.createId('4'), 'N4', 0, 0)]);
    expect(calls).toEqual(['A', 'B', 'C']);
  });

  it('[AO1] [AO2] [AO3] [SE6] batches effects, forbids remote inside user tx, and enforces runSideEffects nesting', () => {
    const stickies = store.table(StickyNote);
    const id1 = stickies.createId('1');
    const id2 = stickies.createId('2');

    const observedCounts: number[] = [];
    const allNotes = stickies.ids();
    disposables.add(
      new Autorun(context, (reader) => {
        observedCounts.push(allNotes.read(reader).size);
      })
    );

    const beforeCreate = vi.fn((n: StickyNote) => n);
    const afterCreate = vi.fn();
    const opComplete = vi.fn();
    disposables.add(stickies.onBeforeCreate(beforeCreate));
    disposables.add(stickies.onAfterCreate(afterCreate));
    disposables.add(store.onOperationComplete(opComplete));

    // Nested `runSideEffects: false` inside enabled outer tx skips `beforeCreate` for id2,
    // while folding `afterCreate` for both id1 and id2 into the outer commit flush (AO3)
    const tx = store.beginTransaction();
    try {
      store.put([new StickyNote(id1, 'One', 0, 0)]);

      expect(() => store.beginTransaction({ source: 'remote' })).toThrow(
        'Cannot begin a remote StoreTransaction while inside a user transaction.'
      );

      const nestedNoBefore = store.beginTransaction({ runSideEffects: false });
      try {
        store.put([new StickyNote(id2, 'Two', 0, 0)]);
        nestedNoBefore.commit();
      } finally {
        nestedNoBefore.dispose();
      }

      expect(afterCreate).not.toHaveBeenCalled();
      tx.commit();
    } finally {
      tx.dispose();
    }

    expect(observedCounts).toEqual([0, 2]);
    expect(beforeCreate).toHaveBeenCalledTimes(1);
    expect(afterCreate).toHaveBeenCalledTimes(2);
    expect(opComplete).toHaveBeenCalledTimes(1);

    // Top-level `runSideEffects: false` cannot be re-enabled by nested `runSideEffects: true`
    beforeCreate.mockClear();
    afterCreate.mockClear();
    opComplete.mockClear();

    const offTx = store.beginTransaction({ runSideEffects: false });
    try {
      const innerOn = store.beginTransaction({ runSideEffects: true });
      try {
        store.put([new StickyNote(stickies.createId('3'), 'Three', 0, 0)]);
        innerOn.commit();
      } finally {
        innerOn.dispose();
      }
      offTx.commit();
    } finally {
      offTx.dispose();
    }

    expect(beforeCreate).not.toHaveBeenCalled();
    expect(afterCreate).not.toHaveBeenCalled();
    expect(opComplete).not.toHaveBeenCalled();

    // setSideEffectsEnabled(false) disables globally until re-enabled
    store.setSideEffectsEnabled(false);
    store.put([new StickyNote(stickies.createId('4'), 'Four', 0, 0)]);
    expect(beforeCreate).not.toHaveBeenCalled();
    expect(afterCreate).not.toHaveBeenCalled();
    store.setSideEffectsEnabled(true);
  });

  it('[AO4] [AO5] [AO6] [AO7] [AO8] deduplicates after*, guards recursion depth, settles operationComplete, and attributes remote cascades to user', () => {
    const stickies = store.table(StickyNote, {
      isEqual: EqualityComparer.forEquatable(),
    });
    const id1 = stickies.createId('1');
    const log: string[] = [];

    disposables.add(
      stickies.onAfterCreate((n, source) => log.push(`create:${n.getText()}:${source}`))
    );
    disposables.add(
      stickies.onAfterChange((prev, next, source) =>
        log.push(`change:${prev.getText()}->${next.getText()}:${source}`)
      )
    );
    disposables.add(
      stickies.onAfterDelete((n, source) => log.push(`delete:${n.getText()}:${source}`))
    );
    disposables.add(store.onOperationComplete((source) => log.push(`complete:${source}`)));

    // Create + delete in same transaction -> no afterCreate/afterDelete, only operationComplete
    const tx1 = store.beginTransaction();
    try {
      store.put([new StickyNote(id1, 'Temp', 0, 0)]);
      store.remove([id1]);
      tx1.commit();
    } finally {
      tx1.dispose();
    }
    expect(log).toEqual(['complete:user']);
    log.length = 0;

    // Create + update in same transaction -> single afterCreate with final value
    const tx2 = store.beginTransaction();
    try {
      store.put([new StickyNote(id1, 'V1', 0, 0)]);
      store.update(id1, (n) => n.withText('V2'));
      tx2.commit();
    } finally {
      tx2.dispose();
    }
    expect(log).toEqual(['create:V2:user', 'complete:user']);
    log.length = 0;

    // [AO5] Update to V3 then back to IEquatable V2 -> afterChange suppressed
    const tx3 = store.beginTransaction();
    try {
      store.update(id1, (n) => n.withText('V3'));
      store.put([new StickyNote(id1, 'V2', 0, 0)]);
      tx3.commit();
    } finally {
      tx3.dispose();
    }
    expect(log).toEqual(['complete:user']);
    log.length = 0;

    // [AO8] Remote transaction where afterCreate cascades a local modification:
    // 1st round receives 'remote'; cascading change & 2nd round are attributed to 'user'!
    const cascadeId = stickies.createId('remote_note');
    const cascadeSub = stickies.onAfterCreate((note) => {
      if (note.id === cascadeId) {
        store.update(cascadeId, (n) => n.withText('NormalizedLocally'));
      }
    });
    const historySources: ChangeSource[] = [];
    disposables.add(store.onDidChange((e) => historySources.push(e.source)));

    const remoteTx = store.beginTransaction({ source: 'remote' });
    try {
      const nestedRemote = store.beginTransaction();
      try {
        store.put([new StickyNote(cascadeId, 'FromPeer', 0, 0)]);
        nestedRemote.commit();
      } finally {
        nestedRemote.dispose();
      }
      remoteTx.commit();
    } finally {
      remoteTx.dispose();
    }
    cascadeSub.dispose();

    expect(log).toEqual([
      'create:FromPeer:remote',
      'change:FromPeer->NormalizedLocally:user',
      'complete:user',
    ]);
    expect(historySources).toEqual(['remote', 'user']);

    // [AO6] Infinite recursion throws after 100 rounds and rolls back the entire transaction!
    const loopId = stickies.createId('loop');
    disposables.add(
      stickies.onAfterCreate((n) => {
        if (n.id === loopId) {
          store.update(loopId, (curr) => curr.withPosition(curr.getX() + 1, 0));
        }
      })
    );
    disposables.add(
      stickies.onAfterChange((_prev, next) => {
        if (next.id === loopId) {
          store.update(loopId, (curr) => curr.withPosition(curr.getX() + 1, 0));
        }
      })
    );

    expect(() => store.put([new StickyNote(loopId, 'Infinite', 0, 0)])).toThrow(
      'Maximum store update depth exceeded.'
    );
    expect(store.readHas(loopId, undefined)).toBe(false);
  });
});

const AbstractDisposablePlaceholder = {
  dispose(): void {},
};
