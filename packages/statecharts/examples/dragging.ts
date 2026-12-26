import { WritableValue, type IncrementalContext, type IReader } from '@llvkagami/incremental-value';
import {
  AtomicState,
  CompoundState,
  type IStateContext,
  type IStateEnterContext,
} from '../src/index.js';

/** A one-dimensional canvas keeps the example focused on gesture ownership. */
export class StickyNote {
  private readonly _x: WritableValue<number>;

  public constructor(context: IncrementalContext, x: number) {
    this._x = new WritableValue(context, x, { name: 'StickyNote.x' });
  }

  public readX(reader: IReader | undefined): number {
    return this._x.read(reader);
  }

  public setX(x: number): void {
    this._x.set(x);
  }
}

export class PointerDownEvent {
  public readonly note: StickyNote;
  public readonly x: number;

  public constructor(note: StickyNote, x: number) {
    this.note = note;
    this.x = x;
  }
}

export class PointerMoveEvent {
  public readonly x: number;

  public constructor(x: number) {
    this.x = x;
  }
}

export class PointerUpEvent {}
export class CancelEvent {}

class PressInfo {
  public readonly note: StickyNote;
  public readonly originX: number;

  public constructor(down: PointerDownEvent) {
    this.note = down.note;
    this.originX = down.x;
  }

  public canStartDrag(move: PointerMoveEvent): boolean {
    return Math.abs(move.x - this.originX) >= 4;
  }
}

class DragSession {
  private readonly _note: StickyNote;
  private readonly _originX: number;
  private readonly _initialX: number;
  private readonly _firstMove: PointerMoveEvent;

  public constructor(press: PressInfo, firstMove: PointerMoveEvent) {
    this._note = press.note;
    this._originX = press.originX;
    // Keep the note and its reactive cell. Only the starting coordinate is a snapshot.
    this._initialX = press.note.readX(undefined);
    this._firstMove = firstMove;
  }

  public applyFirstMove(): void {
    this.move(this._firstMove);
  }

  public move(event: PointerMoveEvent): void {
    this._note.setX(this._initialX + (event.x - this._originX));
  }

  public cancel(): void {
    this._note.setX(this._initialX);
  }
}

class DraggingState extends AtomicState<DragSession> {
  public constructor(idle: AtomicState) {
    super('dragging');
    this.addInternalTransition(PointerMoveEvent, {
      action: (ctx, move) => ctx.getData().move(move),
    });
    this.addTransition(PointerUpEvent, idle);
    this.addTransition(CancelEvent, idle);
  }

  protected override _onEnter(ctx: IStateEnterContext<DragSession>): void {
    // The move crossing the threshold has already been consumed by the pressed state.
    ctx.getData().applyFirstMove();
  }

  protected override _onExit(ctx: IStateContext<DragSession>): void {
    // Keep the position on release. Cancel, tool changes and shutdown restore the note.
    if (!(ctx.getEvent() instanceof PointerUpEvent)) {
      ctx.getData().cancel();
    }
  }
}

export class NoteTool extends CompoundState {
  public readonly dragging: DraggingState;

  public constructor() {
    super('noteTool');
    const idle = new AtomicState('idle');
    const pressed = new AtomicState<PressInfo>('pressed');
    this.dragging = new DraggingState(idle);
    this.addChildren(idle, pressed, this.dragging).setInitial(idle);

    idle.addTransition(PointerDownEvent, pressed, {
      createData: (_ctx, down) => new PressInfo(down),
    });
    pressed.addTransition(PointerMoveEvent, this.dragging, {
      guard: (ctx, move) => ctx.getData().canStartDrag(move),
      createData: (ctx, move) => new DragSession(ctx.getData(), move),
    });
    pressed.addTransition(PointerUpEvent, idle);
    pressed.addTransition(CancelEvent, idle);
  }
}
