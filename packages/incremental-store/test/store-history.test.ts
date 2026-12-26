import { Emitter, Event } from '@llvkagami/event';
import {
  EventScheduler,
  IncrementalContext,
  RESET_VALUE,
} from '@llvkagami/incremental-value';
import { DisposableStore } from '@llvkagami/lifecycle';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  reverseRecordsDiff,
  Store,
  type HistoryEntry,
} from '../src/index.js';
import { ReviewComment } from './review-comment.js';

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
    const store = disposables.add(new Store<ReviewComment>(context));
    const comments = store.getTable(ReviewComment);
    const id1 = comments.createId('1');
    const id2 = comments.createId('2');

    const rev0 = context.getRevision();
    expect(store.getHistory().read(undefined)).toBe(0);

    const allEvents: HistoryEntry<ReviewComment>[] = [];
    const remoteOnlyEvents: HistoryEntry<ReviewComment>[] = [];
    disposables.add(store.onDidChange((e) => allEvents.push(e)));
    disposables.add(
      Event.filter(store.onDidChange, (e) => e.source === 'remote')((e) =>
        remoteOnlyEvents.push(e)
      )
    );

    const tx = store.beginTransaction();
    try {
      store.put([new ReviewComment(id1, 'Draft')]);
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
      store.put([new ReviewComment(id2, 'FromPeer')]);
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
      new Store<ReviewComment>(context, { historyScheduler: scheduler })
    );
    const comments = store.getTable(ReviewComment);

    const n1 = new ReviewComment(comments.createId('1'), 'N1');
    const n2 = new ReviewComment(comments.createId('2'), 'N2');
    const nRemote = new ReviewComment(comments.createId('remote'), 'Remote');
    const n3 = new ReviewComment(comments.createId('3'), 'N3');

    const received1: { source: string; addedIds: string[] }[] = [];
    const commits: HistoryEntry<ReviewComment>[] = [];
    disposables.add(store.onDidCommit((entry) => commits.push(entry)));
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

    // Only history waits for the frame. Commits retain the transaction boundaries.
    expect(commits.map((entry) => Object.keys(entry.changes.added))).toEqual([
      [n1.id], [n2.id], [nRemote.id], [n3.id],
    ]);
    expect(received1).toHaveLength(0);

    frameEmitter.fire();
    expect(received1).toEqual([
      { source: 'user', addedIds: [n1.id, n2.id] },
      { source: 'remote', addedIds: [nRemote.id] },
      { source: 'user', addedIds: [n3.id] },
    ]);

    // [H5] Subscribing a second listener flushes pending history to the first so the second never
    // sees pre-subscription changes
    const n4 = new ReviewComment(comments.createId('4'), 'N4');
    store.put([n4]);
    expect(received1).toHaveLength(3);

    const received2 = vi.fn();
    const sub2 = store.onDidChange(received2);
    expect(received1).toHaveLength(4);
    expect(received2).not.toHaveBeenCalled();
    sub2.dispose();

    // [H14] Disposing a listener flushes pending changes to it before removing it
    const n5 = new ReviewComment(comments.createId('5'), 'N5');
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
    store.put([new ReviewComment(comments.createId('6'), 'N6')]);
    expect(() => throwingSub.dispose()).not.toThrow();
    expect(consoleSpy).toHaveBeenCalledWith(err);
    consoleSpy.mockRestore();

    // [H12] store.dispose() delivers pending entries before tearing down
    const finalListener = vi.fn();
    store.onDidChange(finalListener);
    store.put([new ReviewComment(comments.createId('7'), 'N7')]);
    expect(finalListener).not.toHaveBeenCalled();
    store.dispose();
    expect(finalListener).toHaveBeenCalledTimes(1);
  });

  it.each(['subscribe', 'unsubscribe'] as const)(
    'keeps uncommitted history private when listeners %s during a transaction',
    (operation) => {
      const store = disposables.add(new Store<ReviewComment>(context));
      const comments = store.getTable(ReviewComment);
      const dropped = new ReviewComment(comments.createId('discarded'), 'Discarded');
      const saved = new ReviewComment(comments.createId('saved'), 'Saved');
      const first = vi.fn();
      const second = vi.fn();
      disposables.add(store.onDidChange(first));
      const subscription = operation === 'unsubscribe' ? store.onDidChange(second) : undefined;
      const tx = store.beginTransaction();
      try {
        store.put([dropped]);
        if (subscription) {
          subscription.dispose();
        } else {
          disposables.add(store.onDidChange(second));
        }
        expect(first).not.toHaveBeenCalled();
        expect(second).not.toHaveBeenCalled();
      } finally {
        tx.dispose();
      }
      expect(first).not.toHaveBeenCalled();
      expect(second).not.toHaveBeenCalled();

      store.put([saved]);
      const changes = { added: { [saved.id]: saved }, updated: {}, removed: {} };
      expect(first).toHaveBeenCalledExactlyOnceWith({ changes, source: 'user' });
      expect(second).toHaveBeenCalledTimes(operation === 'subscribe' ? 1 : 0);
    }
  );

  it('does not leak a rejected commit when onWillCommit registers a history listener', () => {
    const store = disposables.add(new Store<ReviewComment>(context));
    const comment = new ReviewComment(store.getTable(ReviewComment).createId(), 'Draft');
    const history = vi.fn();
    disposables.add(store.onDidChange(history));
    disposables.add(
      store.onWillCommit(() => {
        disposables.add(store.onDidChange(history));
        throw new Error('Rejected');
      })
    );
    expect(() => store.put([comment])).toThrow('Rejected');
    expect(history).not.toHaveBeenCalled();
    expect(store.readHas(comment.id, undefined)).toBe(false);
  });

  it('preserves subscription boundaries without publishing an open transaction', () => {
    const store = disposables.add(new Store<ReviewComment>(context));
    const comments = store.getTable(ReviewComment);
    const first = new ReviewComment(comments.createId('first'), 'First');
    const second = new ReviewComment(comments.createId('second'), 'Second');
    const early: string[] = [];
    const late: string[] = [];
    const commits = vi.fn();
    disposables.add(store.onDidCommit(commits));
    disposables.add(store.onDidChange(({ changes }) => early.push(...Object.keys(changes.added))));
    const tx = store.beginTransaction();
    try {
      store.put([first]);
      disposables.add(store.onDidChange(({ changes }) => late.push(...Object.keys(changes.added))));
      store.put([second]);
      expect(early).toEqual([]);
      expect(late).toEqual([]);
      tx.commit();
    } finally {
      tx.dispose();
    }
    expect(early).toEqual([first.id, second.id]);
    expect(late).toEqual([second.id]);
    expect(commits).toHaveBeenCalledTimes(1);
  });

  it('delivers earlier scheduled changes to a departing listener without leaking a rollback', () => {
    const frame = disposables.add(new Emitter<void>());
    const historyScheduler = disposables.add(new EventScheduler(frame.event));
    const store = disposables.add(new Store<ReviewComment>(context, { historyScheduler }));
    const comments = store.getTable(ReviewComment);
    const first = new ReviewComment(comments.createId('first'), 'Saved');
    const dropped = new ReviewComment(comments.createId('dropped'), 'Discarded');
    const last = new ReviewComment(comments.createId('last'), 'Saved');
    const early: string[] = [];
    const late: string[] = [];
    const sub = store.onDidChange(({ changes }) => early.push(...Object.keys(changes.added)));
    store.put([first]);

    const tx = context.beginTransaction();
    try {
      store.put([dropped]);
      sub.dispose();
      expect(early).toEqual([first.id]);
      disposables.add(store.onDidChange(({ changes }) => late.push(...Object.keys(changes.added))));
    } finally {
      tx.dispose();
    }
    store.put([last]);
    expect(late).toEqual([]);
    frame.fire();
    expect(early).toEqual([first.id]);
    expect(late).toEqual([last.id]);
  });

  it('flushes only previously committed history when a scheduler fires in an open context', () => {
    const frame = disposables.add(new Emitter<void>());
    const historyScheduler = disposables.add(new EventScheduler(frame.event));
    const store = disposables.add(new Store<ReviewComment>(context, { historyScheduler }));
    const comments = store.getTable(ReviewComment);
    const first = new ReviewComment(comments.createId('first'), 'First');
    const second = new ReviewComment(comments.createId('second'), 'Second');
    const history: string[][] = [];
    disposables.add(store.onDidChange(({ changes }) => history.push(Object.keys(changes.added))));
    store.put([first]);
    const tx = context.beginTransaction();
    try {
      store.put([second]);
      frame.fire();
      expect(history).toEqual([[first.id]]);
      tx.commit();
    } finally {
      tx.dispose();
    }
    expect(history).toEqual([[first.id]]);
    frame.fire();
    expect(history).toEqual([[first.id], [second.id]]);
  });

  it('delivers only successful store commits when the enclosing context settles', () => {
    const store = disposables.add(new Store<ReviewComment>(context));
    const comments = store.getTable(ReviewComment);
    const first = new ReviewComment(comments.createId('first'), 'First');
    const second = new ReviewComment(comments.createId('second'), 'Second');
    const dropped = new ReviewComment(comments.createId('dropped'), 'Dropped');
    const commits: HistoryEntry<ReviewComment>[] = [];
    const subscription = store.onDidCommit((entry) => commits.push(entry));

    const aborted = context.beginTransaction();
    try {
      store.put([dropped]);
    } finally {
      aborted.dispose();
    }
    expect(commits).toHaveLength(0);

    const outer = context.beginTransaction();
    try {
      store.put([first]);
      const nested = context.beginTransaction();
      try {
        store.put([dropped]);
      } finally {
        nested.dispose();
      }
      store.put([second]);
      expect(commits).toHaveLength(0);
      outer.commit();
    } finally {
      outer.dispose();
    }
    subscription.dispose();
    store.remove([first.id]);
    expect(commits.map((entry) => Object.keys(entry.changes.added))).toEqual([
      [first.id], [second.id],
    ]);
  });

  it.each([true, false])('keeps writes from onDidCommit separate with history first = %s', (historyFirst) => {
    const store = disposables.add(new Store<ReviewComment>(context));
    const comments = store.getTable(ReviewComment);
    const draft = new ReviewComment(comments.createId('draft'), 'Draft');
    const final = draft.withText('Final');
    const commits: HistoryEntry<ReviewComment>[] = [];
    const history: HistoryEntry<ReviewComment>[] = [];
    const recordHistory = (entry: HistoryEntry<ReviewComment>) => history.push(entry);
    if (historyFirst) {
      disposables.add(store.onDidChange(recordHistory));
    }
    disposables.add(
      store.onDidCommit(({ changes }) => {
        if (changes.added[draft.id]) {
          store.put([final]);
        }
      })
    );
    disposables.add(store.onDidCommit((entry) => commits.push(entry)));
    if (!historyFirst) {
      disposables.add(store.onDidChange(recordHistory));
    }
    store.put([draft]);
    expect(commits).toHaveLength(2);
    expect(commits[0].changes.added[draft.id]).toBe(draft);
    expect(commits[1].changes.updated[draft.id]).toEqual([draft, final]);
    expect(history).toEqual(commits);
  });

  it('[H7] [H9] [H11] beginChangeRecorder, applyDiff + reverseRecordsDiff undo/redo, and rollback exclusion', () => {
    const store = disposables.add(new Store<ReviewComment>(context));
    const comments = store.getTable(ReviewComment);
    const id1 = comments.createId('1');
    const id2 = comments.createId('2');
    const idDropped = comments.createId('dropped');

    store.put([new ReviewComment(id1, 'Original1'), new ReviewComment(id2, 'Original2')]);

    const seenByListener: HistoryEntry<ReviewComment>[] = [];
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
          store.put([new ReviewComment(idDropped, 'NeverCommitted')]);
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
    const didCreateSpy = vi.fn();
    disposables.add(comments.onDidCreate(didCreateSpy));

    store.applyDiff(reverseRecordsDiff(forwardDiff), { runSideEffects: false });
    expect(store.read(id1, undefined)?.getText()).toBe('Original1');
    expect(store.read(id2, undefined)?.getText()).toBe('Original2');
    expect(didCreateSpy).not.toHaveBeenCalled();

    // Redo via forwardDiff
    store.applyDiff(forwardDiff);
    expect(store.read(id1, undefined)?.getText()).toBe('Edited1');
    expect(store.readHas(id2, undefined)).toBe(false);
  });

  it('[H13] [H14] isolates throwing listeners and preserves ordering when a listener writes and disposes itself mid-flush', () => {
    const store = disposables.add(new Store<ReviewComment>(context));
    const comments = store.getTable(ReviewComment);

    const secondReceived = vi.fn();
    const badSub = store.onDidChange(() => {
      throw new Error('boom');
    });
    const goodSub = store.onDidChange(secondReceived);

    expect(() => store.put([new ReviewComment(comments.createId('1'), 'One')])).toThrow('boom');
    expect(secondReceived).toHaveBeenCalledTimes(1);
    badSub.dispose();
    goodSub.dispose();

    // Mid-flush write + self-dispose delivers current batch to remaining listeners before follow-up batch
    const orderedBatches: string[][] = [];
    const nFirst = new ReviewComment(comments.createId('first'), 'First');
    const nSecond = new ReviewComment(comments.createId('second'), 'Second');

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
