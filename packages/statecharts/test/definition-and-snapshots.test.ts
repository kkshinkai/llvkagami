import { Autorun } from '@llvkagami/incremental-value';
import { describe, expect, it } from 'vitest';
import {
  type AbstractStateNode,
  AtomicState,
  CompoundState,
  HistoryState,
  ParallelState,
  Statechart,
  StatechartValidationError,
} from '../src/index.js';

class Go {}

describe('Reusable state definitions', () => {
  it('seals the entire graph after validation while allowing another interpreter', () => {
    const idle = new AtomicState('idle');
    const busy = new AtomicState<number>('busy');
    const tool = new CompoundState('tool').addChildren(idle, busy).setInitial(idle);
    const root = new ParallelState('root').addRegion(tool);
    const childList = tool.getChildren();
    const histories = tool.getHistoryStates();
    const chart = new Statechart({ root });
    const extra = new AtomicState('extra');
    const history = new HistoryState('previous', 'shallow', idle);
    const invalid = [
      () => idle.addTransition(Go, busy, { createData: () => 1 }),
      () => idle.addInternalTransition(Go, {}),
      () => idle.addEventlessTransition(idle),
      () => idle.addDelayedTransition(10, idle),
      () => idle.deferEvent(Go),
      () => tool.addCompletionTransition(idle),
      () => tool.addChild(extra),
      () => tool.setInitial(extra),
      () => tool.addHistoryState(history),
      () => root.addRegion(new CompoundState('new')),
      () => new CompoundState('wrapper').addChild(root),
    ];
    for (const change of invalid) {
      expect(change).toThrow(StatechartValidationError);
    }
    expect(Object.isFrozen(childList)).toBe(true);
    expect(Object.isFrozen(histories)).toBe(true);
    expect(extra.getParent()).toBeNull();
    expect(history.getOwner()).toBeNull();
    expect(root.getParent()).toBeNull();
    const second = new Statechart({ root });
    chart.start();
    second.start();
    chart.dispose();
    expect(second.readIsIn(idle, undefined)).toBe(true);
    second.dispose();
    expect(() => idle.addTransition(Go, idle)).toThrow(StatechartValidationError);
  });

  it('allows repairs after validation fails without partially sealing a subtree', () => {
    const a = new AtomicState('a');
    const b = new AtomicState('b');
    a.addTransition(Go, b);
    const root = new CompoundState('root').addChild(a).setInitial(a);
    expect(() => new Statechart({ root })).toThrow(StatechartValidationError);
    root.addChild(b);
    a.deferEvent(Go);
    const chart = new Statechart({ root });
    chart.start();
    chart.send(new Go());
    expect(chart.readIsIn(b, undefined)).toBe(true);
    chart.dispose();
  });
});

describe('Configuration snapshots', () => {
  it('protects transition snapshots shared by listeners without freezing application events', () => {
    const a = new AtomicState('a');
    const b = new AtomicState('b');
    a.addTransition(Go, b);
    const root = new CompoundState('root').addChildren(a, b).setInitial(a);
    const chart = new Statechart({ root });
    chart.start();
    const event = new Go();
    const frozen: boolean[] = [];
    chart.onDidTransition(step => {
      frozen.push(Object.isFrozen(step), Object.isFrozen(step.entered), Object.isFrozen(step.exited));
    });
    chart.send(event);
    expect(frozen).toEqual([true, true, true]);
    expect(Object.isFrozen(event)).toBe(false);
    expect(Object.isFrozen(b)).toBe(false);
    chart.dispose();
  });

  it('exposes only read operations, including during iteration and speculative reads', () => {
    const a = new AtomicState('a');
    const b = new AtomicState('b');
    a.addTransition(Go, b);
    const root = new CompoundState('root').addChildren(a, b).setInitial(a);
    const chart = new Statechart({ root });
    chart.start();
    const context = chart.getIncrementalContext();
    const snapshots: ReadonlySet<AbstractStateNode>[] = [];
    const observer = new Autorun(context, reader => {
      snapshots.push(chart.readActiveConfiguration(reader));
    });
    const initial = snapshots[0]!;
    expect(initial).toBe(chart.readActiveConfiguration(undefined));
    expect(() => (initial as Set<AbstractStateNode>).clear()).toThrow(TypeError);
    expect(() => Set.prototype.delete.call(initial, a)).toThrow(TypeError);
    expect(initial.has(a)).toBe(true);
    expect([...initial.keys()]).toEqual([root, a]);
    expect([...initial.values()]).toEqual([root, a]);
    expect([...initial.entries()]).toEqual([[root, root], [a, a]]);
    const values: AbstractStateNode[] = [];
    initial.forEach(function (this: AbstractStateNode[], value, key, set) {
      expect(value).toBe(key);
      expect(set).toBe(initial);
      this.push(value);
    }, values);
    expect(values).toEqual([root, a]);
    const tx = context.beginTransaction();
    chart.send(new Go());
    const tentative = chart.readActiveConfiguration(undefined);
    expect(() => (tentative as Set<AbstractStateNode>).add(a)).toThrow(TypeError);
    expect([...tentative]).toEqual([root, b]);
    tx.commit();
    expect(snapshots).toHaveLength(2);
    expect([...initial]).toEqual([root, a]);
    expect([...snapshots[1]!]).toEqual([root, b]);
    observer.dispose();
    chart.dispose();
  });
});
