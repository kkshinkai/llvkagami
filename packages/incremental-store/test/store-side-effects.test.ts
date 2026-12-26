import {
  Autorun,
  EqualityComparer,
  IncrementalContext,
} from '@llvkagami/incremental-value';
import { DisposableStore } from '@llvkagami/lifecycle';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Store, type ChangeSource, type HistoryEntry } from '../src/index.js';
import { ReviewComment } from './review-comment.js';

describe('Store side effects & atomic transaction semantics (SE, AO)', () => {
  let context: IncrementalContext;
  let store: Store<ReviewComment>;
  let disposables: DisposableStore;

  beforeEach(() => {
    context = new IncrementalContext();
    store = new Store<ReviewComment>(context);
    disposables = new DisposableStore();
    disposables.add(store);
  });

  afterEach(() => {
    disposables.dispose();
  });

  it('[SE1] [SE2] [SE3] [SE4] chains onWill* handlers, blocks updates/deletes, and isolates mid-dispatch edits', () => {
    const comments = store.getTable(ReviewComment);
    const id1 = comments.createId('1');
    const id2 = comments.createId('2');

    disposables.add(comments.onWillCreate((n) => n.withPosition(n.getLine() + 10, n.getColumn())));
    disposables.add(comments.onWillCreate((n) => n.withPosition(n.getLine() * 2, n.getColumn())));

    store.put([
      new ReviewComment(id1, 'Comment 1', 5, 0, true),
      new ReviewComment(id2, 'Comment 2'),
    ]);
    expect(store.read(id1, undefined)?.getLine()).toBe(30); // (5 + 10) * 2

    // Returning the previous record from onWillUpdate cancels the update.
    disposables.add(comments.onWillUpdate((prev, next) => (prev.isLocked() ? prev : next)));
    const onChangeSpy = vi.fn();
    disposables.add(store.onDidChange(onChangeSpy));

    store.update(id1, (n) => n.withText('Blocked'));
    expect(store.read(id1, undefined)?.getText()).toBe('Comment 1');
    expect(onChangeSpy).not.toHaveBeenCalled();

    // Returning false from onWillDelete protects locked comments.
    disposables.add(
      comments.onWillDelete((comment) => {
        if (comment.isLocked()) {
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
    const subA = comments.onDidCreate(() => {
      calls.push('A');
      subA.dispose();
      subB.dispose();
      disposables.add(comments.onDidCreate(() => calls.push('C')));
    });
    subB = comments.onDidCreate(() => calls.push('B'));

    store.put([new ReviewComment(comments.createId('3'), 'N3', 0, 0)]);
    expect(calls).toEqual(['A', 'B']);

    store.put([new ReviewComment(comments.createId('4'), 'N4', 0, 0)]);
    expect(calls).toEqual(['A', 'B', 'C']);
  });

  it('[AO1] [AO2] [AO3] [SE6] batches effects, forbids remote inside user tx, and enforces runSideEffects nesting', () => {
    const comments = store.getTable(ReviewComment);
    const id1 = comments.createId('1');
    const id2 = comments.createId('2');

    const observedCounts: number[] = [];
    disposables.add(
      new Autorun(context, (reader) => {
        observedCounts.push(comments.readAllIds(reader).size);
      })
    );

    const willCreate = vi.fn((n: ReviewComment) => n);
    const didCreate = vi.fn();
    const willCommit = vi.fn();
    const didCommit = vi.fn();
    disposables.add(store.onDidCommit(didCommit));
    disposables.add(comments.onWillCreate(willCreate));
    disposables.add(comments.onDidCreate(didCreate));
    disposables.add(store.onWillCommit(willCommit));

    // Nested `runSideEffects: false` inside enabled outer tx skips `onWillCreate` for id2,
    // while folding `onDidCreate` for both id1 and id2 into the outer commit flush (AO3)
    const tx = store.beginTransaction();
    try {
      store.put([new ReviewComment(id1, 'One', 0, 0)]);

      expect(() => store.beginTransaction({ source: 'remote' })).toThrow(
        'Cannot begin a remote StoreTransaction while inside a user transaction.'
      );

      const nestedWithoutInterceptors = store.beginTransaction({ runSideEffects: false });
      try {
        store.put([new ReviewComment(id2, 'Two', 0, 0)]);
        nestedWithoutInterceptors.commit();
      } finally {
        nestedWithoutInterceptors.dispose();
      }

      expect(didCreate).not.toHaveBeenCalled();
      tx.commit();
    } finally {
      tx.dispose();
    }

    expect(observedCounts).toEqual([0, 2]);
    expect(willCreate).toHaveBeenCalledTimes(1);
    expect(didCreate).toHaveBeenCalledTimes(2);
    expect(willCommit).toHaveBeenCalledTimes(1);
    expect(Object.keys(willCommit.mock.calls[0][0].added)).toEqual([id1, id2]);
    expect(didCommit).toHaveBeenCalledTimes(1);

    // Top-level `runSideEffects: false` cannot be re-enabled by nested `runSideEffects: true`
    willCreate.mockClear();
    didCreate.mockClear();
    willCommit.mockClear();

    const offTx = store.beginTransaction({ runSideEffects: false });
    try {
      const innerOn = store.beginTransaction({ runSideEffects: true });
      try {
        store.put([new ReviewComment(comments.createId('3'), 'Three', 0, 0)]);
        innerOn.commit();
      } finally {
        innerOn.dispose();
      }
      offTx.commit();
    } finally {
      offTx.dispose();
    }

    expect(willCreate).not.toHaveBeenCalled();
    expect(didCreate).not.toHaveBeenCalled();
    expect(willCommit).not.toHaveBeenCalled();

    // setSideEffectsEnabled(false) disables globally until re-enabled
    store.setSideEffectsEnabled(false);
    store.put([new ReviewComment(comments.createId('4'), 'Four', 0, 0)]);
    expect(willCreate).not.toHaveBeenCalled();
    expect(didCreate).not.toHaveBeenCalled();
    expect(willCommit).not.toHaveBeenCalled();
    expect(didCommit).toHaveBeenCalledTimes(3);
    store.setSideEffectsEnabled(true);
  });

  it('[AO4] [AO5] [AO6] [AO7] [AO8] deduplicates onDid*, guards recursion depth, settles onWillCommit, and attributes remote cascades to user', () => {
    const comments = store.getTable(ReviewComment, {
      isEqual: EqualityComparer.forEquatable(),
    });
    const id1 = comments.createId('1');
    const log: string[] = [];

    disposables.add(
      comments.onDidCreate((n, source) => log.push(`create:${n.getText()}:${source}`))
    );
    disposables.add(
      comments.onDidUpdate((prev, next, source) =>
        log.push(`update:${prev.getText()}->${next.getText()}:${source}`)
      )
    );
    disposables.add(
      comments.onDidDelete((n, source) => log.push(`delete:${n.getText()}:${source}`))
    );
    const pending: HistoryEntry<ReviewComment>[] = [];
    const committed: HistoryEntry<ReviewComment>[] = [];
    disposables.add(store.onDidCommit((entry) => committed.push(entry)));
    disposables.add(
      store.onWillCommit((changes, source) => {
        log.push(`willCommit:${source}`);
        pending.push({ changes, source });
      })
    );

    // Create + delete in same transaction -> no onDidCreate/onDidDelete, only onWillCommit
    const tx1 = store.beginTransaction();
    try {
      store.put([new ReviewComment(id1, 'Temp', 0, 0)]);
      store.remove([id1]);
      tx1.commit();
    } finally {
      tx1.dispose();
    }
    expect(log).toEqual(['willCommit:user']);
    expect(pending.at(-1)?.changes).toEqual({ added: {}, updated: {}, removed: {} });
    log.length = 0;

    // Create + update in same transaction -> single onDidCreate with final value
    const tx2 = store.beginTransaction();
    try {
      store.put([new ReviewComment(id1, 'V1', 0, 0)]);
      store.update(id1, (n) => n.withText('V2'));
      tx2.commit();
    } finally {
      tx2.dispose();
    }
    expect(log).toEqual(['create:V2:user', 'willCommit:user']);
    log.length = 0;

    // [AO5] Update to V3 then back to IEquatable V2 -> onDidUpdate suppressed
    const tx3 = store.beginTransaction();
    try {
      store.update(id1, (n) => n.withText('V3'));
      store.put([new ReviewComment(id1, 'V2', 0, 0)]);
      tx3.commit();
    } finally {
      tx3.dispose();
    }
    expect(log).toEqual(['willCommit:user']);
    expect(pending.at(-1)?.changes).toEqual({ added: {}, updated: {}, removed: {} });
    log.length = 0;

    // [AO8] Remote transaction where onDidCreate cascades a local modification:
    // 1st round receives 'remote'; cascading change & 2nd round are attributed to 'user'!
    const cascadeId = comments.createId('remote_comment');
    const cascadeSub = comments.onDidCreate((comment) => {
      if (comment.id === cascadeId) {
        store.update(cascadeId, (n) => n.withText('NormalizedLocally'));
      }
    });
    const historySources: ChangeSource[] = [];
    disposables.add(store.onDidChange((e) => historySources.push(e.source)));

    const remoteTx = store.beginTransaction({ source: 'remote' });
    try {
      const nestedRemote = store.beginTransaction();
      try {
        store.put([new ReviewComment(cascadeId, 'FromPeer', 0, 0)]);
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
      'update:FromPeer->NormalizedLocally:user',
      'willCommit:user',
    ]);
    expect(historySources).toEqual(['remote', 'user']);
    expect(pending.at(-1)?.changes.added[cascadeId].getText()).toBe('NormalizedLocally');
    expect(committed).toHaveLength(2);
    expect(committed[1].source).toBe('remote');
    expect(committed[1].changes).toEqual(pending.at(-1)?.changes);

    // [AO6] Infinite recursion throws after 100 rounds and rolls back the entire transaction!
    const loopId = comments.createId('loop');
    disposables.add(
      comments.onDidCreate((n) => {
        if (n.id === loopId) {
          store.update(loopId, (curr) => curr.withPosition(curr.getLine() + 1, 0));
        }
      })
    );
    disposables.add(
      comments.onDidUpdate((_prev, next) => {
        if (next.id === loopId) {
          store.update(loopId, (curr) => curr.withPosition(curr.getLine() + 1, 0));
        }
      })
    );

    expect(() => store.put([new ReviewComment(loopId, 'Infinite', 0, 0)])).toThrow(
      'Maximum store update depth exceeded.'
    );
    expect(store.readHas(loopId, undefined)).toBe(false);
  });

  it('excludes rolled-back context writes from table hooks and both commit diffs', () => {
    const comments = store.getTable(ReviewComment);
    const original = new ReviewComment(comments.createId('original'), 'Original');
    const updated = original.withText('Saved');
    const retained = new ReviewComment(comments.createId('retained'), 'Retained');
    const dropped = new ReviewComment(comments.createId('dropped'), 'Discarded');
    const added = new ReviewComment(comments.createId('added'), 'Added');
    store.put([original, retained]);
    const created = vi.fn();
    const changed = vi.fn();
    const deleted = vi.fn();
    const willCommit = vi.fn();
    const didCommit = vi.fn();
    const history = vi.fn();
    disposables.add(comments.onDidCreate(created));
    disposables.add(comments.onDidUpdate(changed));
    disposables.add(comments.onDidDelete(deleted));
    disposables.add(store.onWillCommit(willCommit));
    disposables.add(store.onDidCommit(didCommit));
    disposables.add(store.onDidChange(history));
    const recorder = disposables.add(store.beginChangeRecorder());

    const outer = store.beginTransaction();
    try {
      store.put([updated]);
      const inner = context.beginTransaction();
      try {
        store.put([dropped, updated.withText('Discarded')]);
        store.remove([retained.id]);
      } finally {
        inner.dispose();
      }
      // Reuse the history version of the first discarded write.
      store.put([added]);
      outer.commit();
    } finally {
      outer.dispose();
    }

    const changes = {
      added: { [added.id]: added },
      updated: { [original.id]: [original, updated] },
      removed: {},
    };
    expect(created).toHaveBeenCalledExactlyOnceWith(added, 'user');
    expect(changed).toHaveBeenCalledExactlyOnceWith(original, updated, 'user');
    expect(deleted).not.toHaveBeenCalled();
    expect(willCommit).toHaveBeenCalledExactlyOnceWith(changes, 'user');
    expect(didCommit).toHaveBeenCalledExactlyOnceWith({ changes, source: 'user' });
    expect(history).toHaveBeenCalledExactlyOnceWith({ changes, source: 'user' });
    expect(recorder.getChanges()).toEqual(changes);
  });

  it('ignores context savepoints rolled back inside table and commit hooks', () => {
    const comments = store.getTable(ReviewComment);
    const saved = new ReviewComment(comments.createId('saved'), 'Saved');
    const discarded = new ReviewComment(comments.createId('discarded'), 'Discarded');
    const tryEdit = () => {
      const nested = context.beginTransaction();
      try {
        store.put([discarded]);
      } finally {
        nested.dispose();
      }
    };
    const willCommit = vi.fn(tryEdit);
    const didCommit = vi.fn();
    disposables.add(comments.onDidCreate(tryEdit));
    disposables.add(store.onWillCommit(willCommit));
    disposables.add(store.onDidCommit(didCommit));

    const tx = store.beginTransaction({ source: 'remote' });
    try {
      store.put([saved]);
      tx.commit();
    } finally {
      tx.dispose();
    }
    const changes = { added: { [saved.id]: saved }, updated: {}, removed: {} };
    expect(willCommit).toHaveBeenCalledExactlyOnceWith(changes, 'remote');
    expect(didCommit).toHaveBeenCalledExactlyOnceWith({ changes, source: 'remote' });
  });

  it('delivers squashed updates and table cascades without a history subscription', () => {
    const comments = store.getTable(ReviewComment);
    const original = new ReviewComment(comments.createId('main'), 'Original');
    const draft = original.withText('Draft');
    const final = original.withText('Final');
    const reply = new ReviewComment(comments.createId('reply'), 'Reply');
    const discarded = new ReviewComment(comments.createId('discarded'), 'Discarded');
    store.put([original]);

    const pending: HistoryEntry<ReviewComment>[] = [];
    disposables.add(comments.onDidUpdate(() => store.put([reply])));
    const subscription = store.onWillCommit((changes, source) => {
      pending.push({ changes, source });
    });
    const tx = store.beginTransaction();
    try {
      store.put([draft]);
      const nested = store.beginTransaction();
      try {
        store.put([discarded]);
        store.remove([original.id]);
      } finally {
        nested.dispose();
      }
      store.put([final]);
      expect(pending).toHaveLength(0);
      tx.commit();
    } finally {
      tx.dispose();
      subscription.dispose();
    }
    store.remove([reply.id]);
    expect(pending).toEqual([{
      changes: {
        added: { [reply.id]: reply },
        updated: { [original.id]: [original, final] },
        removed: {},
      },
      source: 'user',
    }]);
  });

  it('rolls back the entire transaction if a later onWillCommit pass throws', () => {
    const comments = store.getTable(ReviewComment);
    const draft = new ReviewComment(comments.createId('draft'), 'Draft');
    const final = draft.withText('Final');
    const committed = vi.fn();
    const history = vi.fn();
    disposables.add(store.onDidCommit(committed));
    disposables.add(store.onDidChange(history));
    const subscription = store.onWillCommit((changes) => {
      if (changes.added[draft.id]) {
        store.put([final]);
      } else {
        expect(changes.updated[draft.id]).toEqual([draft, final]);
        throw new Error('Rejected review');
      }
    });
    expect(() => store.put([draft])).toThrow('Rejected review');
    expect(store.readHas(draft.id, undefined)).toBe(false);
    expect(store.isInTransaction()).toBe(false);
    expect(committed).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();

    subscription.dispose();
    store.put([final]);
    expect(committed).toHaveBeenCalledTimes(1);
    expect(history).toHaveBeenCalledTimes(1);
  });

  it('includes earlier table passes when a hook subscribes before commit', () => {
    const comments = store.getTable(ReviewComment);
    const draft = new ReviewComment(comments.createId('draft'), 'Draft');
    const final = draft.withText('Final');
    const willCommit = vi.fn();
    const didCommit = vi.fn();
    disposables.add(comments.onDidCreate(() => store.put([final])));
    disposables.add(
      comments.onDidUpdate(() => {
        disposables.add(store.onWillCommit(willCommit));
        disposables.add(store.onDidCommit(didCommit));
      })
    );
    store.put([draft]);
    const changes = { added: { [draft.id]: final }, updated: {}, removed: {} };
    expect(willCommit).toHaveBeenCalledWith(changes, 'user');
    expect(didCommit).toHaveBeenCalledWith({ changes, source: 'user' });
  });
});

const AbstractDisposablePlaceholder = {
  dispose(): void {},
};
