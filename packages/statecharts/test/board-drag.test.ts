import { reverseRecordsDiff, type RecordsDiff } from '@llvkagami/incremental-store';
import { Autorun } from '@llvkagami/incremental-value';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BeginDragEvent,
  type BoardRecord,
  CancelEvent,
  DropEvent,
  MoveEvent,
  NoteBoard,
} from '../examples/board-drag.js';

describe('Note board with a connected arrow', () => {
  let board: NoteBoard;
  let commits: RecordsDiff<BoardRecord>[];
  let history: RecordsDiff<BoardRecord>[];

  beforeEach(() => {
    board = new NoteBoard();
    commits = [];
    history = [];
    board.store.onDidCommit(entry => commits.push(entry.changes));
    board.store.onDidChange(entry => history.push(entry.changes));
  });

  afterEach(() => board.dispose());

  it('shows a shared preview without storing intermediate positions or undoing a cancellation', () => {
    const { chart, store, noteId, arrowId } = board;
    const shapes = store.getTable('shape');
    expect(shapes.readAllIds(undefined)).toEqual(new Set([noteId, arrowId]));
    const saved = store.read(noteId, undefined);
    const frames: number[][] = [];
    const view = new Autorun(store.getContext(), reader => {
      frames.push([board.readPlacement(reader).x, board.readArrowTipX(reader)]);
    });
    chart.send(new BeginDragEvent(100));
    chart.send(new MoveEvent(105, false));
    chart.send(new MoveEvent(112, true));
    expect(board.readPlacement(undefined)).toEqual({ x: 92, inColumn: true });
    expect(store.read(noteId, undefined)).toBe(saved);
    expect(store.read(board.columnId, undefined)?.occupant).toBeNull();
    chart.send(new CancelEvent());
    expect(board.readPlacement(undefined)).toEqual({ x: 80, inColumn: false });
    expect(commits).toEqual([]);
    expect(history).toEqual([]);
    expect(frames).toEqual([[80, 80], [80, 80], [85, 85], [92, 92], [80, 80]]);
    view.dispose();
  });

  it('commits the drop target and position together and restores both in a single undo', () => {
    const { chart, store, arrowId, noteId, columnId } = board;
    const arrow = store.read(arrowId, undefined);
    const batches: string[][] = [];
    store.onWillCommit(changes => batches.push(Object.keys(changes.updated)));
    chart.send(new BeginDragEvent(100));
    chart.send(new MoveEvent(112, true));
    chart.send(new DropEvent());
    expect(batches).toEqual([[noteId, columnId]]);
    expect(commits).toHaveLength(1);
    expect(history).toHaveLength(1);
    expect(board.readPlacement(undefined)).toEqual({ x: 92, inColumn: true });
    expect(store.read(columnId, undefined)?.occupant).toBe(noteId);
    expect(store.read(arrowId, undefined)).toBe(arrow);
    expect(board.readArrowTipX(undefined)).toBe(92);

    store.applyDiff(reverseRecordsDiff(history[0]!), { runSideEffects: false });
    expect(board.readPlacement(undefined)).toEqual({ x: 80, inColumn: false });
    expect(board.readArrowTipX(undefined)).toBe(80);
  });

  it('resets the preview between gestures and skips a drop without changes', () => {
    const { chart } = board;
    chart.send(new BeginDragEvent(100));
    chart.send(new MoveEvent(112, true));
    chart.send(new CancelEvent());
    chart.send(new BeginDragEvent(90));
    expect(board.readPlacement(undefined)).toEqual({ x: 80, inColumn: false });
    chart.send(new DropEvent());
    expect(commits).toEqual([]);
    chart.send(new BeginDragEvent(90));
    chart.send(new MoveEvent(100, false));
    chart.send(new DropEvent());
    expect(commits).toHaveLength(1);
    expect(Object.keys(commits[0]!.updated)).toEqual([board.noteId]);
    expect(board.readPlacement(undefined)).toEqual({ x: 90, inColumn: false });
  });

  it('keeps the session and preview usable after a rejected drop or enclosing rollback', () => {
    const { chart, store } = board;
    const initial = store.read(board.noteId, undefined);
    chart.send(new BeginDragEvent(100));
    chart.send(new MoveEvent(112, true));
    const reject = store.onWillCommit(() => { throw new Error('Column is locked'); });
    expect(() => chart.send(new DropEvent())).toThrow('Column is locked');
    reject.dispose();
    expect(store.read(board.noteId, undefined)).toBe(initial);
    expect(store.read(board.columnId, undefined)?.occupant).toBeNull();
    expect(board.readPlacement(undefined)).toEqual({ x: 92, inColumn: true });
    const outer = store.getContext().beginTransaction();
    chart.send(new DropEvent());
    expect(store.read(board.columnId, undefined)?.occupant).toBe(board.noteId);
    outer.abort();
    expect(store.read(board.noteId, undefined)).toBe(initial);
    expect(store.read(board.columnId, undefined)?.occupant).toBeNull();
    expect(commits).toEqual([]);
    expect(history).toEqual([]);
    chart.send(new MoveEvent(120, true));
    chart.send(new DropEvent());
    expect(board.readPlacement(undefined)).toEqual({ x: 100, inColumn: true });
    expect(commits).toHaveLength(1);
    expect(history).toHaveLength(1);
  });
});
