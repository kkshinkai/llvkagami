import { Store, type IRecord, type RecordId } from '@llvkagami/incremental-store';
import { IncrementalContext, WritableValue, type IReader } from '@llvkagami/incremental-value';
import { AbstractDisposable } from '@llvkagami/lifecycle';
import { AtomicState, CompoundState, Statechart } from '../src/index.js';

// A note and an arrow share one shape table. The arrow stores the target's identity,
// so drawing it never requires a second copy of the moving note's position.
type Shape = StickyNote | Arrow;
type ShapeId = RecordId<Shape>;

class StickyNote implements IRecord<'shape', ShapeId> {
  public readonly type = 'shape';
  public readonly id: ShapeId;
  public readonly x: number;

  public constructor(id: ShapeId, x: number) {
    this.id = id;
    this.x = x;
  }
}

class Arrow implements IRecord<'shape', ShapeId> {
  public readonly type = 'shape';
  public readonly id: ShapeId;
  public readonly targetId: ShapeId;

  public constructor(id: ShapeId, targetId: ShapeId) {
    this.id = id;
    this.targetId = targetId;
  }
}

// The example board has one column with a single slot.
interface IColumn extends IRecord<'column', RecordId<IColumn>> {
  readonly occupant: ShapeId | null;
}

export type BoardRecord = Shape | IColumn;

export interface INotePlacement {
  readonly x: number;
  readonly inColumn: boolean;
}

export class BeginDragEvent {
  public readonly pointerX: number;

  public constructor(pointerX: number) {
    this.pointerX = pointerX;
  }
}

export class MoveEvent {
  public readonly pointerX: number;
  public readonly overColumn: boolean;

  public constructor(pointerX: number, overColumn: boolean) {
    this.pointerX = pointerX;
    this.overColumn = overColumn;
  }
}

export class DropEvent {}
export class CancelEvent {}

class DragSession {
  private readonly _offset: number;
  private readonly _initial: INotePlacement;
  private readonly _preview: WritableValue<INotePlacement>;

  public constructor(
    pointerX: number,
    initial: INotePlacement,
    preview: WritableValue<INotePlacement>,
  ) {
    this._offset = pointerX - initial.x;
    this._initial = initial;
    this._preview = preview;
  }

  public begin(): void {
    this._preview.set(this._initial);
  }

  public move(event: MoveEvent): void {
    this._preview.set({ x: event.pointerX - this._offset, inColumn: event.overColumn });
  }

  public readPlacement(reader: IReader | undefined): INotePlacement {
    return this._preview.read(reader);
  }
}

/**
 * A one-dimensional board. The caller owns the board and disposes it after use.
 * BeginDragEvent marks a recognized drag. The input layer performs hit testing.
 *
 * @example
 * ```ts
 * const board = new NoteBoard();
 * const view = new Autorun(board.store.getContext(), reader => {
 *   console.log(board.readPlacement(reader), board.readArrowTipX(reader));
 * });
 * board.chart.send(new BeginDragEvent(100));
 * board.chart.send(new MoveEvent(112, true)); // Both previews move from 80 to 92.
 * board.chart.send(new DropEvent());          // The store now contains the drop.
 * view.dispose();
 * board.dispose();
 * ```
 */
export class NoteBoard extends AbstractDisposable {
  public readonly store: Store<BoardRecord>;
  public readonly chart: Statechart;
  public readonly noteId = Store.createId<Shape>('shape', 'note');
  public readonly arrowId = Store.createId<Shape>('shape', 'arrow');
  public readonly columnId = Store.createId<IColumn>('column', 'inbox');

  private readonly _preview: WritableValue<INotePlacement>;
  private readonly _dragging = new AtomicState<DragSession>('dragging', {
    onEnter: ctx => ctx.getData().begin(),
  });

  public constructor() {
    super();
    const context = new IncrementalContext();
    this.store = this._register(new Store<BoardRecord>(context, {
      initialRecords: [
        new StickyNote(this.noteId, 80),
        new Arrow(this.arrowId, this.noteId),
        { type: 'column', id: this.columnId, occupant: null },
      ],
    }));
    this._preview = new WritableValue(context, this._readStoredPlacement(undefined));

    const idle = new AtomicState('idle');
    const root = new CompoundState('tool').addChildren(idle, this._dragging).setInitial(idle);
    idle.addTransition(BeginDragEvent, this._dragging, {
      createData: (_ctx, event) =>
        new DragSession(event.pointerX, this._readStoredPlacement(undefined), this._preview),
    });
    this._dragging.addInternalTransition(MoveEvent, {
      action: (ctx, event) => ctx.getData().move(event),
    });
    // The action still has the source session after exit. Cancel simply stops
    // displaying the preview. Neither exit needs to write a compensating record.
    this._dragging.addTransition(DropEvent, idle, {
      action: ctx => this._commitPlacement(ctx.getData().readPlacement(undefined)),
    });
    this._dragging.addTransition(CancelEvent, idle);

    this.chart = this._register(new Statechart({ root, context }));
    this.chart.start();
  }

  public readPlacement(reader: IReader | undefined): INotePlacement {
    return this.chart.readIsIn(this._dragging, reader)
      ? this._preview.read(reader)
      : this._readStoredPlacement(reader);
  }

  public readArrowTipX(reader: IReader | undefined): number {
    const arrow = this.store.read(this.arrowId, reader);
    if (!(arrow instanceof Arrow) || arrow.targetId !== this.noteId) {
      throw new Error('The arrow must point to the board note.');
    }
    return this.readPlacement(reader).x;
  }

  private _readStoredPlacement(reader: IReader | undefined): INotePlacement {
    const note = this.store.read(this.noteId, reader);
    const column = this.store.read(this.columnId, reader);
    if (!(note instanceof StickyNote) || !column) {
      throw new Error('The board needs a note and a column.');
    }
    return { x: note.x, inColumn: column.occupant === note.id };
  }

  private _commitPlacement(placement: INotePlacement): void {
    // The chart batches reactions. The store transaction also groups the two
    // document writes into one commit for hooks and undo history.
    const tx = this.store.beginTransaction();
    try {
      const current = this._readStoredPlacement(undefined);
      if (placement.x !== current.x) {
        this.store.put([new StickyNote(this.noteId, placement.x)]);
      }
      if (placement.inColumn !== current.inColumn) {
        this.store.put([{
          type: 'column',
          id: this.columnId,
          occupant: placement.inColumn ? this.noteId : null,
        }]);
      }
      tx.commit();
    } finally {
      tx.dispose();
    }
  }
}
