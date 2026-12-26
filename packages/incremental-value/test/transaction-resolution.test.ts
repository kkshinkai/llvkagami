import { describe, expect, it } from 'vitest';
import { Autorun, ComputedValue, IncrementalContext, WritableValue } from '../src/index.js';

describe('Transaction resolution', () => {
  it('settles nested savepoints only when the final outcome is known', () => {
    const context = new IncrementalContext();
    const outcomes: string[] = [];
    const root = context.beginTransaction();
    root.onDidResolve(outcome => outcomes.push('root ' + outcome));
    const child = context.beginTransaction();
    child.onDidResolve(outcome => outcomes.push('child ' + outcome));
    const grandchild = context.beginTransaction();
    grandchild.onDidResolve(outcome => outcomes.push('grandchild ' + outcome));
    grandchild.commit();
    child.commit();
    expect(outcomes).toEqual([]);
    const sibling = context.beginTransaction();
    sibling.onDidResolve(outcome => outcomes.push('sibling ' + outcome));
    sibling.abort();
    expect(outcomes).toEqual(['sibling aborted']);
    root.dispose();
    expect(outcomes).toEqual([
      'sibling aborted', 'root aborted', 'child aborted', 'grandchild aborted',
    ]);
    expect(() => child.onDidResolve(() => {})).toThrow(/settled/);
  });

  it('exposes fresh computed values before reactions run and honors unsubscription', () => {
    const context = new IncrementalContext();
    const value = new WritableValue(context, 1);
    const double = new ComputedValue(context, reader => value.read(reader) * 2);
    const trace: string[] = [];
    const observer = new Autorun(context, reader => {
      trace.push('effect ' + double.read(reader));
    });
    const outer = context.beginTransaction();
    const inner = context.beginTransaction();
    value.set(7);
    inner.onDidResolve(outcome => trace.push(outcome + ' ' + double.read(undefined)));
    const unused = inner.onDidResolve(() => trace.push('unsubscribed'));
    inner.commit();
    unused.dispose();
    outer.commit();
    expect(trace).toEqual(['effect 2', 'committed 14', 'effect 14']);
    observer.dispose();
  });

  it('resolves overlapping savepoints as aborted and restores their values', () => {
    const context = new IncrementalContext();
    const value = new WritableValue(context, 1);
    const trace: string[] = [];
    const outer = context.beginTransaction();
    outer.onDidResolve(outcome => trace.push(outcome + ' ' + value.read(undefined)));
    value.set(2);
    const inner = context.beginTransaction();
    inner.onDidResolve(outcome => trace.push(outcome + ' ' + value.read(undefined)));
    value.set(3);
    expect(() => outer.commit()).toThrow('Transaction boundaries overlap');
    expect(trace).toEqual(['aborted 2', 'aborted 1']);
    expect(context.isInTransaction()).toBe(false);
  });
});
