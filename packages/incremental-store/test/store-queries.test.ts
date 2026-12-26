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

type DiagnosticSeverity = 'warning' | 'info' | 'error';

class Diagnostic implements IRecord<'diagnostic', RecordId<Diagnostic>>, IEquatable<Diagnostic> {
  public static readonly type = 'diagnostic' as const;
  public readonly type = Diagnostic.type;
  public readonly id: RecordId<Diagnostic>;
  private readonly _text: string;
  private readonly _severity: DiagnosticSeverity;
  private readonly _offset: number;
  private readonly _tag: string | undefined;

  public constructor(
    id: RecordId<Diagnostic>,
    text: string,
    severity: DiagnosticSeverity,
    offset: number,
    tag?: string
  ) {
    this.id = id;
    this._text = text;
    this._severity = severity;
    this._offset = offset;
    this._tag = tag;
  }

  public getText(): string {
    return this._text;
  }

  public getSeverity(): DiagnosticSeverity {
    return this._severity;
  }

  public getOffset(): number {
    return this._offset;
  }

  public getTag(): string | undefined {
    return this._tag;
  }

  public withText(text: string): Diagnostic {
    return new Diagnostic(this.id, text, this._severity, this._offset, this._tag);
  }

  public withSeverity(severity: DiagnosticSeverity): Diagnostic {
    return new Diagnostic(this.id, this._text, severity, this._offset, this._tag);
  }

  public withOffset(offset: number): Diagnostic {
    return new Diagnostic(this.id, this._text, this._severity, offset, this._tag);
  }

  public equals(other: Diagnostic): boolean {
    return (
      this.id === other.id &&
      this._text === other._text &&
      this._severity === other._severity &&
      this._offset === other._offset &&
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

type TestRecord = Diagnostic | DocRecord;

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
    const diagnostics = store.getTable(Diagnostic, {
      isEqual: EqualityComparer.forEquatable(),
    });
    const docs = store.getTable<DocRecord>('doc');

    expect(store.getTable(Diagnostic)).toBe(diagnostics);
    expect(diagnostics.history()).toBe(diagnostics.history());

    const n1 = new Diagnostic(diagnostics.createId('1'), 'Hello', 'warning', 10);
    store.put([n1]);

    const diagnosticHistory = diagnostics.history();
    const baselineValue = diagnosticHistory.read(undefined);
    const rev1 = context.getRevision();

    // Mutating `doc` leaves `diagnosticHistory` untouched (QH3)
    store.put([
      {
        id: docs.createId('d1'),
        type: 'doc',
        title: 'Spec',
        metadata: { sessionId: 'alpha' },
      },
    ]);
    expect(diagnosticHistory.read(undefined)).toBe(baselineValue);
    expect(diagnosticHistory.getDiffSince(rev1)).toEqual([]);

    // Add -> update -> remove of a new diagnostic within one window cancels out completely (QH2)
    const transient = new Diagnostic(diagnostics.createId('temp'), 'T1', 'info', 0);
    store.put([transient]);
    store.update(transient.id, (n) => n.withText('T2'));
    store.remove([transient.id]);
    expect(diagnosticHistory.read(undefined)).toBe(baselineValue);

    // Remove -> put back equal class instance also cancels out when table `isEqual` is configured (QH2)
    store.remove([n1.id]);
    store.put([new Diagnostic(n1.id, 'Hello', 'warning', 10)]);
    expect(diagnosticHistory.read(undefined)).toBe(baselineValue);
  });

  it('[QI1] [QI3] [QI4] StoreIndex indexes private class getters and nested objects, omits undefined, and emits IndexDiffs', () => {
    const diagnostics = store.getTable(Diagnostic);
    const docs = store.getTable<DocRecord>('doc');

    const n1 = new Diagnostic(diagnostics.createId('1'), 'A', 'warning', 10, 'urgent');
    const n2 = new Diagnostic(diagnostics.createId('2'), 'B', 'warning', 50); // tag is undefined
    const n3 = new Diagnostic(diagnostics.createId('3'), 'C', 'info', 100, 'backlog');
    store.put([n1, n2, n3]);

    const bySeverity = diagnostics.createIndex((n) => n.getSeverity());
    const byTag = diagnostics.createIndex((n) => n.getTag());

    expect(bySeverity.read(undefined).get('warning')).toEqual(new Set([n1.id, n2.id]));
    expect(bySeverity.read(undefined).get('info')).toEqual(new Set([n3.id]));
    expect(byTag.read(undefined).get('urgent')).toEqual(new Set([n1.id]));
    expect(byTag.read(undefined).get(undefined as unknown as string)).toBeUndefined();

    // [QI4] Updating non-indexed field `text` keeps the exact same Map reference
    const mapBefore = bySeverity.read(undefined);
    store.update(n1.id, (n) => n.withText('A-edited'));
    expect(bySeverity.read(undefined)).toBe(mapBefore);

    // [QI3] Moving n2 from 'warning' to 'error' and deleting n3 updates buckets and emits IndexDiff
    const revBeforeMove = context.getRevision();
    store.update(n2.id, (n) => n.withSeverity('error'));
    store.remove([n3.id]);

    expect(bySeverity.read(undefined).get('warning')).toEqual(new Set([n1.id]));
    expect(bySeverity.read(undefined).get('error')).toEqual(new Set([n2.id]));
    expect(bySeverity.read(undefined).has('info')).toBe(false); // empty bucket dropped

    const diffs = bySeverity.getDiffSince(revBeforeMove);
    if (diffs === RESET_VALUE) {
      throw new Error('Expected incremental IndexDiff');
    }
    expect(diffs).toHaveLength(1);
    expect(diffs[0].get('warning')).toEqual({ removed: new Set([n2.id]) });
    expect(diffs[0].get('error')).toEqual({ added: new Set([n2.id]) });
    expect(diffs[0].get('info')).toEqual({ removed: new Set([n3.id]) });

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
    const diagnostics = store.getTable(Diagnostic);
    const bySeverity = diagnostics.createIndex((n) => n.getSeverity());
    const byOffset = diagnostics.createIndex((n) => n.getOffset());
    const byTag = diagnostics.createIndex((n) => n.getTag());

    const n1 = new Diagnostic(diagnostics.createId('1'), 'N1', 'warning', 50, 'todo');
    const n2 = new Diagnostic(diagnostics.createId('2'), 'N2', 'warning', 250, 'done');
    const n3 = new Diagnostic(diagnostics.createId('3'), 'N3', 'info', 300); // tag undefined
    store.put([n1, n2, n3]);

    // [QE1] `notEqualTo` excludes records where extracted value is `undefined`, matching the index
    const notDone = byTag.notEqualTo('done');
    expect(notDone.matches(n1)).toBe(true);
    expect(notDone.matches(n2)).toBe(false);
    expect(notDone.matches(n3)).toBe(false);
    expect(diagnostics.readRecords(notDone, undefined)).toEqual([n1]);

    // [QE2] [QE5] Combine equality, range and exclusion predicates.
    const matchingWarnings = StoreCondition.and(
      bySeverity.equalTo('warning'),
      byOffset.greaterThan(100),
      byTag.notEqualTo('todo')
    );
    expect(diagnostics.readRecords(matchingWarnings, undefined)).toEqual([n2]);
    expect(diagnostics.readRecords(bySeverity.equalTo('error'), undefined)).toBe(EMPTY_ARRAY);
    expect(diagnostics.readRecords(StoreCondition.all(), undefined)).toHaveLength(3);

    // [QQ2] Dynamic reactive query parameter with IEquatable query deduplication
    const minOffset = new WritableValue(context, 100);
    const activeSeverity = new WritableValue<DiagnosticSeverity>(context, 'warning');

    let queryBuildCount = 0;
    const matching = diagnostics.createQuery((reader) => {
      queryBuildCount++;
      return bySeverity
        .equalTo(activeSeverity.read(reader))
        .and(byOffset.greaterThan(minOffset.read(reader)));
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
    minOffset.set(0);
    expect(matching.readIds(undefined)).toEqual(new Set([n1.id, n2.id]));
    const idDiffs = matching.getIdHistory().getDiffSince(revBeforeParam);
    expect(idDiffs).toEqual([{ added: new Set([n1.id]) }]);

    // Equivalent conditions preserve the matching set even when their inputs change.
    const clampThreshold = new WritableValue(context, -10);
    const clampedQuery = diagnostics.createQuery((reader) =>
      byOffset.greaterThan(Math.max(0, clampThreshold.read(reader)))
    );
    const clampedSet1 = clampedQuery.readIds(undefined);
    clampThreshold.set(-5); // Math.max(0, -5) is still 0 -> StoreCondition.equals returns true!
    expect(clampedQuery.readIds(undefined)).toBe(clampedSet1);
    expect(queryBuildCount).toBe(2);
  });

  it('tracks empty buckets and matching records only when the caller supplies a reader', () => {
    const diagnostics = store.getTable(Diagnostic);
    const bySeverity = diagnostics.createIndex((diagnostic) => diagnostic.getSeverity());
    const warning = bySeverity.equalTo('warning');
    const snapshots: string[][] = [];
    const counts: number[] = [];
    const first: (string | undefined)[] = [];
    const untracked = new ComputedValue(context, () => diagnostics.readRecords(warning, undefined));
    expect(untracked.read(undefined)).toBe(EMPTY_ARRAY);

    disposables.add(
      new Autorun(context, (reader) => {
        const records = diagnostics.readRecords(warning, reader);
        snapshots.push(records.map((diagnostic) => diagnostic.getText()));
      })
    );
    disposables.add(
      new Autorun(context, (reader) => {
        counts.push(diagnostics.readIds(warning, reader).size);
      })
    );
    disposables.add(
      new Autorun(context, (reader) => {
        first.push(diagnostics.readFirstRecord(warning, reader)?.getText());
      })
    );
    const diagnostic = new Diagnostic(diagnostics.createId('1'), 'A', 'warning', 0);
    const other = new Diagnostic(diagnostics.createId('2'), 'B', 'info', 0);
    store.put([diagnostic, other]);
    store.put([other.withText('B2')]);
    store.put([diagnostic.withText('A2')]);
    store.remove([diagnostic.id]);
    expect(snapshots).toEqual([[], ['A'], ['A2'], []]);
    expect(first).toEqual([undefined, 'A', 'A2', undefined]);
    expect(counts).toEqual([0, 1, 0]);

    store.put([diagnostic]);
    expect(untracked.read(undefined)).toBe(EMPTY_ARRAY);
    expect(diagnostics.readRecords(warning, undefined)).toEqual([diagnostic]);
  });

  it('shares full-table reads and preserves membership across edits and unrelated writes', () => {
    const diagnostics = store.getTable(Diagnostic);
    const docs = store.getTable<DocRecord>('doc');
    const diagnostic = new Diagnostic(diagnostics.createId('1'), 'A', 'warning', 0);
    store.put([diagnostic]);
    const ids = diagnostics.readAllIds(undefined);
    const records = diagnostics.readAllRecords(undefined);
    const all = StoreCondition.all<Diagnostic>();
    expect(diagnostics.readIds(all, undefined)).toBe(ids);
    expect(diagnostics.readRecords(all, undefined)).toBe(records);
    expect(diagnostics.readFirstRecord(all, undefined)).toBe(diagnostic);
    store.put([{ type: 'doc', id: docs.createId('1'), title: 'D', metadata: {} }]);
    expect(diagnostics.readAllRecords(undefined)).toBe(records);
    const edited = diagnostic.withText('A2');
    store.put([edited]);
    expect(diagnostics.readAllIds(undefined)).toBe(ids);
    expect(diagnostics.readAllRecords(undefined)).toEqual([edited]);
    expect(records).toEqual([diagnostic]);
    store.remove([diagnostic.id]);
    expect(diagnostics.readAllRecords(undefined)).toBe(EMPTY_ARRAY);
    expect(diagnostics.readAllIds(undefined).size).toBe(0);
    expect(diagnostics.readFirstRecord(all, undefined)).toBeUndefined();
  });

  it('rebuilds a dynamic selection when a filter is cleared and restores it on rollback', () => {
    const diagnostics = store.getTable(Diagnostic);
    const bySeverity = diagnostics.createIndex((diagnostic) => diagnostic.getSeverity());
    const warning = new Diagnostic(diagnostics.createId('1'), 'A', 'warning', 0);
    const info = new Diagnostic(diagnostics.createId('2'), 'B', 'info', 0);
    store.put([warning, info]);
    const filter = new WritableValue<DiagnosticSeverity | undefined>(context, 'warning');
    const query = diagnostics.createQuery((reader) => {
      const severity = filter.read(reader);
      return severity === undefined ? undefined : bySeverity.equalTo(severity);
    });
    expect(query.readRecords(undefined)).toEqual([warning]);
    const tx = store.beginTransaction();
    try {
      filter.set(undefined);
      expect(query.readCount(undefined)).toBe(2);
      expect(query.readIds(undefined)).toEqual(diagnostics.readAllIds(undefined));
      store.remove([warning.id]);
      expect(query.readRecords(undefined)).toEqual([info]);
      expect(query.readFirstRecord(undefined)).toBe(info);
      tx.abort();
    } finally {
      tx.dispose();
    }
    expect(query.readIds(undefined)).toEqual(new Set([warning.id]));
    expect(query.readRecords(undefined)).toEqual([warning]);
    expect(query.readCount(undefined)).toBe(1);
    expect(query.readFirstRecord(undefined)).toBe(warning);
    expect(diagnostics.readAllIds(undefined)).toEqual(new Set([warning.id, info.id]));
  });

  it('isolates count and first-record observers from unrelated changes to a fixed selection', () => {
    const diagnostics = store.getTable(Diagnostic);
    const bySeverity = diagnostics.createIndex((diagnostic) => diagnostic.getSeverity());
    const query = diagnostics.createQuery(bySeverity.equalTo('warning'));
    const original = new Diagnostic(diagnostics.createId('1'), 'A', 'warning', 0);
    const other = new Diagnostic(diagnostics.createId('2'), 'B', 'info', 0);
    store.put([original, other]);
    const counts: number[] = [];
    const first: (Diagnostic | undefined)[] = [];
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

    const replacement = other.withSeverity('warning');
    store.put([original.withSeverity('info'), replacement]);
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
    const a = store.getTable(Diagnostic);
    const b = other.getTable(Diagnostic);
    const id = a.createId('shared');
    const warning = new Diagnostic(id, 'A', 'warning', 0);
    const info = new Diagnostic(id, 'B', 'info', 0);
    store.put([warning]);
    other.put([info]);
    const foreign = a.createIndex((diagnostic) => diagnostic.getSeverity()).equalTo('warning');
    const bySeverity = b.createIndex((diagnostic) => diagnostic.getSeverity());
    const local = bySeverity.equalTo('info');
    expect(b.readRecords(local, undefined)).toEqual([info]);
    expect(() => b.readRecords(foreign, undefined)).toThrow('different Store');
    expect(() => b.readIds(foreign, undefined)).toThrow('different Store');
    expect(() => b.readFirstRecord(foreign, undefined)).toThrow('different Store');
    expect(() => b.createQuery(foreign)).toThrow('different Store');
    const emptyFirst = bySeverity.equalTo('error').and(foreign);
    expect(() => b.readRecords(emptyFirst, undefined)).toThrow('different Store');

    const useForeign = new WritableValue(context, false);
    const dynamic = b.createQuery((reader) => (useForeign.read(reader) ? foreign : local));
    expect(dynamic.readRecords(undefined)).toEqual([info]);
    useForeign.set(true);
    expect(() => dynamic.readRecords(undefined)).toThrow('different Store');
    useForeign.set(false);
    expect(dynamic.readRecords(undefined)).toEqual([info]);
  });

  it('[QH4] rebuilds StoreIndex and ids cleanly after reading inside a transaction that later rolls back', () => {
    const diagnostics = store.getTable(Diagnostic);
    const n1 = new Diagnostic(diagnostics.createId('1'), 'Base', 'warning', 10);
    store.put([n1]);

    const diagnosticHistory = diagnostics.history();
    const bySeverity = diagnostics.createIndex((n) => n.getSeverity());

    const historyValues = [diagnosticHistory.read(undefined)];
    let storeVersionInsideAbortedTx = -1;

    const phantom = new Diagnostic(diagnostics.createId('phantom'), 'Ghost', 'warning', 20);
    const tx = store.beginTransaction();
    try {
      store.put([phantom]);
      // Read index, ids, and history MID-TRANSACTION before aborting!
      historyValues.push(diagnosticHistory.read(undefined));
      expect(diagnostics.readAllIds(undefined)).toEqual(new Set([n1.id, phantom.id]));
      expect(bySeverity.read(undefined).get('warning')).toEqual(new Set([n1.id, phantom.id]));
      storeVersionInsideAbortedTx = store.getHistory().read(undefined);
      tx.abort();
    } finally {
      tx.dispose();
    }

    expect(store.readHas(phantom.id, undefined)).toBe(false);

    // Next committed put lands `store.getHistory().read(undefined)` on the exact counter seen inside
    // the aborted transaction, verifying that `diagnosticHistory`'s strictly monotonic counter prevents
    // stale caches (`QH4`)!
    const real = new Diagnostic(diagnostics.createId('real'), 'Real', 'info', 30);
    store.put([real]);
    expect(store.getHistory().read(undefined)).toBe(storeVersionInsideAbortedTx);

    historyValues.push(diagnosticHistory.read(undefined));
    expect(historyValues[1]).toBeGreaterThan(historyValues[0]);
    expect(historyValues[2]).toBeGreaterThan(historyValues[1]);

    expect(diagnostics.readAllIds(undefined)).toEqual(new Set([n1.id, real.id]));
    expect(bySeverity.read(undefined).get('warning')).toEqual(new Set([n1.id]));
    expect(bySeverity.read(undefined).get('info')).toEqual(new Set([real.id]));

    // Subsequent incremental updates continue working after the reset rebuild
    const real2 = new Diagnostic(diagnostics.createId('real2'), 'Real2', 'info', 40);
    store.put([real2]);
    expect(diagnostics.readAllIds(undefined)).toEqual(new Set([n1.id, real.id, real2.id]));
    expect(bySeverity.read(undefined).get('info')).toEqual(new Set([real.id, real2.id]));
    expect(diagnostics.readIds(bySeverity.equalTo('info'), undefined)).toEqual(
      new Set([real.id, real2.id])
    );
  });
});
