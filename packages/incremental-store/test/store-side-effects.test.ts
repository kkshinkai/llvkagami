import {
  Autorun,
  EqualityComparer,
  IncrementalContext,
} from '@llvkagami/incremental-value';
import { DisposableStore } from '@llvkagami/lifecycle';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Store, type ChangeSource } from '../src/index.js';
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

  it('[SE1] [SE2] [SE3] [SE4] chains before* handlers, blocks updates/deletes, and isolates mid-dispatch edits', () => {
    const comments = store.getTable(ReviewComment);
    const id1 = comments.createId('1');
    const id2 = comments.createId('2');

    disposables.add(comments.onBeforeCreate((n) => n.withPosition(n.getLine() + 10, n.getColumn())));
    disposables.add(comments.onBeforeCreate((n) => n.withPosition(n.getLine() * 2, n.getColumn())));

    store.put([
      new ReviewComment(id1, 'Comment 1', 5, 0, true),
      new ReviewComment(id2, 'Comment 2'),
    ]);
    expect(store.read(id1, undefined)?.getLine()).toBe(30); // (5 + 10) * 2

    // beforeChange returning prev blocks update completely
    disposables.add(comments.onBeforeChange((prev, next) => (prev.isLocked() ? prev : next)));
    const onChangeSpy = vi.fn();
    disposables.add(store.onDidChange(onChangeSpy));

    store.update(id1, (n) => n.withText('Blocked'));
    expect(store.read(id1, undefined)?.getText()).toBe('Comment 1');
    expect(onChangeSpy).not.toHaveBeenCalled();

    // beforeDelete returning false blocks only locked comments
    disposables.add(
      comments.onBeforeDelete((comment) => {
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
    const subA = comments.onAfterCreate(() => {
      calls.push('A');
      subA.dispose();
      subB.dispose();
      disposables.add(comments.onAfterCreate(() => calls.push('C')));
    });
    subB = comments.onAfterCreate(() => calls.push('B'));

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

    const beforeCreate = vi.fn((n: ReviewComment) => n);
    const afterCreate = vi.fn();
    const opComplete = vi.fn();
    disposables.add(comments.onBeforeCreate(beforeCreate));
    disposables.add(comments.onAfterCreate(afterCreate));
    disposables.add(store.onOperationComplete(opComplete));

    // Nested `runSideEffects: false` inside enabled outer tx skips `beforeCreate` for id2,
    // while folding `afterCreate` for both id1 and id2 into the outer commit flush (AO3)
    const tx = store.beginTransaction();
    try {
      store.put([new ReviewComment(id1, 'One', 0, 0)]);

      expect(() => store.beginTransaction({ source: 'remote' })).toThrow(
        'Cannot begin a remote StoreTransaction while inside a user transaction.'
      );

      const nestedNoBefore = store.beginTransaction({ runSideEffects: false });
      try {
        store.put([new ReviewComment(id2, 'Two', 0, 0)]);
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
        store.put([new ReviewComment(comments.createId('3'), 'Three', 0, 0)]);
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
    store.put([new ReviewComment(comments.createId('4'), 'Four', 0, 0)]);
    expect(beforeCreate).not.toHaveBeenCalled();
    expect(afterCreate).not.toHaveBeenCalled();
    store.setSideEffectsEnabled(true);
  });

  it('[AO4] [AO5] [AO6] [AO7] [AO8] deduplicates after*, guards recursion depth, settles operationComplete, and attributes remote cascades to user', () => {
    const comments = store.getTable(ReviewComment, {
      isEqual: EqualityComparer.forEquatable(),
    });
    const id1 = comments.createId('1');
    const log: string[] = [];

    disposables.add(
      comments.onAfterCreate((n, source) => log.push(`create:${n.getText()}:${source}`))
    );
    disposables.add(
      comments.onAfterChange((prev, next, source) =>
        log.push(`change:${prev.getText()}->${next.getText()}:${source}`)
      )
    );
    disposables.add(
      comments.onAfterDelete((n, source) => log.push(`delete:${n.getText()}:${source}`))
    );
    disposables.add(store.onOperationComplete((source) => log.push(`complete:${source}`)));

    // Create + delete in same transaction -> no afterCreate/afterDelete, only operationComplete
    const tx1 = store.beginTransaction();
    try {
      store.put([new ReviewComment(id1, 'Temp', 0, 0)]);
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
      store.put([new ReviewComment(id1, 'V1', 0, 0)]);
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
      store.put([new ReviewComment(id1, 'V2', 0, 0)]);
      tx3.commit();
    } finally {
      tx3.dispose();
    }
    expect(log).toEqual(['complete:user']);
    log.length = 0;

    // [AO8] Remote transaction where afterCreate cascades a local modification:
    // 1st round receives 'remote'; cascading change & 2nd round are attributed to 'user'!
    const cascadeId = comments.createId('remote_comment');
    const cascadeSub = comments.onAfterCreate((comment) => {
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
      'change:FromPeer->NormalizedLocally:user',
      'complete:user',
    ]);
    expect(historySources).toEqual(['remote', 'user']);

    // [AO6] Infinite recursion throws after 100 rounds and rolls back the entire transaction!
    const loopId = comments.createId('loop');
    disposables.add(
      comments.onAfterCreate((n) => {
        if (n.id === loopId) {
          store.update(loopId, (curr) => curr.withPosition(curr.getLine() + 1, 0));
        }
      })
    );
    disposables.add(
      comments.onAfterChange((_prev, next) => {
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
});

const AbstractDisposablePlaceholder = {
  dispose(): void {},
};
