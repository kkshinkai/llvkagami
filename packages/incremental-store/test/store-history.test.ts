import { Emitter, Event } from '@llvkagami/event';
import {
  EventScheduler,
  IncrementalContext,
  RESET_VALUE,
  type IEquatable,
} from '@llvkagami/incremental-value';
import { DisposableStore } from '@llvkagami/lifecycle';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  reverseRecordsDiff,
  Store,
  type HistoryEntry,
  type IRecord,
  type RecordId,
} from '../src/index.js';

class StickyNote implements IRecord<'sticky', RecordId<StickyNote>>, IEquatable<StickyNote> {
  public static readonly type = 'sticky' as const;
  public readonly type = StickyNote.type;
  public readonly id: RecordId<StickyNote>;
  private readonly _text: string;

  public constructor(id: RecordId<StickyNote>, text: string) {
    this.id = id;
    this._text = text;
  }

  public getText(): string {
    return this._text;
  }

  public withText(text: string): StickyNote {
    return new StickyNote(this.id, text);
  }

  public equals(other: StickyNote): boolean {
    return this.id === other.id && this._text === other._text;
  }
}

describe('Store history, onDidChange, and StoreChangeRecorder (H)', () => {
  let context: IncrementalContext;
  let disposables: DisposableStore;

  beforeEach(() => {
    context = new IncrementalContext();
    disposables = new DisposableStore();
  });

  afterEach(() => {
    disposables.dispose();
  });

  it('[H1] [H3] [H4] getHistory tracks revisions and default onDidChange flushes synchronously on commit', () => {
    const store = disposables.add(new Store<StickyNote>(context));
    const stickies = store.getTable(StickyNote);
    const id1 = stickies.createId('1');
    const id2 = stickies.createId('2');

    const rev0 = context.getRevision();
    expect(store.getHistory().read(undefined)).toBe(0);

    const allEvents: HistoryEntry<StickyNote>[] = [];
    const remoteOnlyEvents: HistoryEntry<StickyNote>[] = [];
    disposables.add(store.onDidChange((e) => allEvents.push(e)));
    disposables.add(
      Event.filter(store.onDidChange, (e) => e.source === 'remote')((e) =>
        remoteOnlyEvents.push(e)
      )
    );

    const tx = store.beginTransaction();
    try {
      store.put([new StickyNote(id1, 'Draft')]);
      store.update(id1, (n) => n.withText('Final'));
      expect(allEvents).toHaveLength(0);
      tx.commit();
    } finally {
      tx.dispose();
    }

    expect(store.getHistory().read(undefined)).toBe(2);
    const diffs = store.getHistory().getDiffSince(rev0);
    expect(diffs).not.toBe(RESET_VALUE);
    expect(diffs).toHaveLength(2);

    // Squashed into one 'user' addition at outermost commit
    expect(allEvents).toHaveLength(1);
    expect(allEvents[0].source).toBe('user');
    expect(allEvents[0].changes.added[id1].getText()).toBe('Final');
    expect(remoteOnlyEvents).toHaveLength(0);

    const remoteTx = store.beginTransaction({ source: 'remote' });
    try {
      store.put([new StickyNote(id2, 'FromPeer')]);
      remoteTx.commit();
    } finally {
      remoteTx.dispose();
    }

    expect(allEvents).toHaveLength(2);
    expect(remoteOnlyEvents).toHaveLength(1);
    expect(remoteOnlyEvents[0].changes.added[id2].getText()).toBe('FromPeer');
  });

  it('[H2] [H3] [H5] [H12] [H14] scheduled onDidChange coalesces across transactions and flushes on subscribe, unsubscribe, and dispose', () => {
    const frameEmitter = disposables.add(new Emitter<void>());
    const scheduler = disposables.add(new EventScheduler(frameEmitter.event));
    const store = disposables.add(
      new Store<StickyNote>(context, { historyScheduler: scheduler })
    );
    const stickies = store.getTable(StickyNote);

    const n1 = new StickyNote(stickies.createId('1'), 'N1');
    const n2 = new StickyNote(stickies.createId('2'), 'N2');
    const nRemote = new StickyNote(stickies.createId('remote'), 'Remote');
    const n3 = new StickyNote(stickies.createId('3'), 'N3');

    const received1: { source: string; addedIds: string[] }[] = [];
    const sub1 = store.onDidChange((entry) => {
      received1.push({
        source: entry.source,
        addedIds: Object.keys(entry.changes.added),
      });
    });

    store.put([n1]);
    store.put([n2]);
    const rTx = store.beginTransaction({ source: 'remote' });
    try {
      store.put([nRemote]);
      rTx.commit();
    } finally {
      rTx.dispose();
    }
    store.put([n3]);

    // Deferred until frameEmitter fires
    expect(received1).toHaveLength(0);

    frameEmitter.fire();
    expect(received1).toEqual([
      { source: 'user', addedIds: [n1.id, n2.id] },
      { source: 'remote', addedIds: [nRemote.id] },
      { source: 'user', addedIds: [n3.id] },
    ]);

    // [H5] Subscribing a second listener flushes pending history to the first so the second never
    // sees pre-subscription changes
    const n4 = new StickyNote(stickies.createId('4'), 'N4');
    store.put([n4]);
    expect(received1).toHaveLength(3);

    const received2 = vi.fn();
    const sub2 = store.onDidChange(received2);
    expect(received1).toHaveLength(4);
    expect(received2).not.toHaveBeenCalled();
    sub2.dispose();

    // [H14] Disposing a listener flushes pending changes to it before removing it
    const n5 = new StickyNote(stickies.createId('5'), 'N5');
    store.put([n5]);
    expect(received1).toHaveLength(4);
    sub1.dispose();
    expect(received1).toHaveLength(5);

    // [H14] Errors thrown during listener-removal flush are logged via console.error, not thrown
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = new Error('teardown listener error');
    const throwingSub = store.onDidChange(() => {
      throw err;
    });
    store.put([new StickyNote(stickies.createId('6'), 'N6')]);
    expect(() => throwingSub.dispose()).not.toThrow();
    expect(consoleSpy).toHaveBeenCalledWith(err);
    consoleSpy.mockRestore();

    // [H12] store.dispose() delivers pending entries before tearing down
    const finalListener = vi.fn();
    store.onDidChange(finalListener);
    store.put([new StickyNote(stickies.createId('7'), 'N7')]);
    expect(finalListener).not.toHaveBeenCalled();
    store.dispose();
    expect(finalListener).toHaveBeenCalledTimes(1);
  });

  it('[H7] [H9] [H11] beginChangeRecorder, applyDiff + reverseRecordsDiff undo/redo, and rollback exclusion', () => {
    const store = disposables.add(new Store<StickyNote>(context));
    const stickies = store.getTable(StickyNote);
    const id1 = stickies.createId('1');
    const id2 = stickies.createId('2');
    const idDropped = stickies.createId('dropped');

    store.put([new StickyNote(id1, 'Original1'), new StickyNote(id2, 'Original2')]);

    const seenByListener: HistoryEntry<StickyNote>[] = [];
    disposables.add(store.onDidChange((e) => seenByListener.push(e)));

    const recorder = store.beginChangeRecorder();
    let forwardDiff;
    try {
      const outerTx = store.beginTransaction();
      try {
        store.update(id1, (n) => n.withText('Edited1'));
        store.remove([id2]);

        const abortedInner = store.beginTransaction();
        try {
          store.put([new StickyNote(idDropped, 'NeverCommitted')]);
          abortedInner.abort();
        } finally {
          abortedInner.dispose();
        }

        outerTx.commit();
      } finally {
        outerTx.dispose();
      }
      forwardDiff = recorder.getChanges();
    } finally {
      recorder.dispose();
    }

    expect(Object.keys(forwardDiff.added)).toEqual([]);
    expect(forwardDiff.updated[id1][1].getText()).toBe('Edited1');
    expect(forwardDiff.removed[id2].getText()).toBe('Original2');
    expect(seenByListener).toHaveLength(1);
    expect(seenByListener[0].changes.added).toEqual({});

    // Undo via reverseRecordsDiff + applyDiff({ runSideEffects: false })
    const afterCreateSpy = vi.fn();
    disposables.add(stickies.onAfterCreate(afterCreateSpy));

    store.applyDiff(reverseRecordsDiff(forwardDiff), { runSideEffects: false });
    expect(store.read(id1, undefined)?.getText()).toBe('Original1');
    expect(store.read(id2, undefined)?.getText()).toBe('Original2');
    expect(afterCreateSpy).not.toHaveBeenCalled();

    // Redo via forwardDiff
    store.applyDiff(forwardDiff);
    expect(store.read(id1, undefined)?.getText()).toBe('Edited1');
    expect(store.readHas(id2, undefined)).toBe(false);
  });

  it('[H13] [H14] isolates throwing listeners and preserves ordering when a listener writes and disposes itself mid-flush', () => {
    const store = disposables.add(new Store<StickyNote>(context));
    const stickies = store.getTable(StickyNote);

    const secondReceived = vi.fn();
    const badSub = store.onDidChange(() => {
      throw new Error('boom');
    });
    const goodSub = store.onDidChange(secondReceived);

    expect(() => store.put([new StickyNote(stickies.createId('1'), 'One')])).toThrow('boom');
    expect(secondReceived).toHaveBeenCalledTimes(1);
    badSub.dispose();
    goodSub.dispose();

    // Mid-flush write + self-dispose delivers current batch to remaining listeners before follow-up batch
    const orderedBatches: string[][] = [];
    const nFirst = new StickyNote(stickies.createId('first'), 'First');
    const nSecond = new StickyNote(stickies.createId('second'), 'Second');

    const writerSub = store.onDidChange(() => {
      store.put([nSecond]);
      writerSub.dispose();
    });
    disposables.add(
      store.onDidChange(({ changes }) => {
        orderedBatches.push(Object.keys(changes.added));
      })
    );

    store.put([nFirst]);
    expect(orderedBatches).toEqual([[nFirst.id], [nSecond.id]]);
  });
});
