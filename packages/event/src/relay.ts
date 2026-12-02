import { AbstractDisposable, toDisposable, type IDisposable } from '@llvkagami/lifecycle';
import { Emitter } from './emitter.js';
import { Event } from './event.js';

/**
 * Repluggable 1-to-N event pipe: exposes a stable {@link event} reference to downstream consumers
 * while allowing the upstream {@link input} `Event` to be swapped at any time.
 *
 * Think of `Relay<T>` as the `Event` counterpart to `MutableDisposable`:
 * - Downstream callers subscribe once to `relay.event` and never need to re-subscribe when the
 *   active target changes (for example, when switching the currently focused editor tab or document).
 * - Upstream subscription is **lazy**: if `relay.event` currently has zero subscribers, setting
 *   `relay.input = nextEvent` stores the reference without subscribing to `nextEvent` until the
 *   first downstream listener arrives; removing the last downstream listener automatically
 *   unsubscribes from `input`.
 * - Setting `relay.input = Event.None` unplugs the current upstream source while keeping downstream
 *   subscriptions intact.
 *
 * @example
 * ```ts
 * class WorkspaceShell extends AbstractDisposable {
 *   private readonly _selectionRelay = this._register(new Relay<Selection>());
 *   public readonly onDidChangeSelection: Event<Selection> = this._selectionRelay.event;
 *
 *   public setActiveEditor(editor: Editor | undefined): void {
 *     this._selectionRelay.input = editor ? editor.onDidChangeSelection : Event.None;
 *   }
 * }
 * ```
 */
export class Relay<T> implements IDisposable {
  private _listening = false;
  private _inputEvent: Event<T> = Event.None;
  private _inputEventListener: IDisposable = AbstractDisposable.None;

  private readonly _emitter = new Emitter<T>({
    onDidAddFirstListener: () => {
      this._listening = true;
      this._inputEventListener = this._inputEvent(this._emitter.fire, this._emitter);
    },
    onDidRemoveLastListener: () => {
      this._listening = false;
      this._inputEventListener.dispose();
      this._inputEventListener = AbstractDisposable.None;
    },
  });

  public readonly event: Event<T> = this._emitter.event;

  /**
   * Switches the upstream event source. If downstream listeners are currently attached, immediately
   * unsubscribes from the previous input and subscribes to `event`.
   */
  public set input(event: Event<T>) {
    this._inputEvent = event;

    if (this._listening) {
      this._inputEventListener.dispose();
      this._inputEventListener = event(this._emitter.fire, this._emitter);
    }
  }

  public dispose(): void {
    this._inputEventListener.dispose();
    this._emitter.dispose();
  }
}

interface MultiplexedEntry<T> {
  readonly event: Event<T>;
  listener: IDisposable | null;
}

/**
 * Dynamically aggregates a changing set of upstream `Event<T>` streams into a single output {@link event}.
 *
 * Compare with `Event.any` and `Relay`:
 * - `Event.any(a, b, c)` merges a **static** tuple of events known up front.
 * - `Relay` forwards **at most one** active upstream event that gets replaced over time.
 * - `EventMultiplexer` merges **zero-to-many** upstream events that can be added and removed
 *   independently at runtime via {@link add}.
 *
 * Lazy subscription guarantee:
 * Upstream events registered via {@link add} are **not** subscribed to while `multiplexer.event`
 * has zero downstream listeners; all registered sources are hooked when the first downstream
 * listener subscribes and unhooked as soon as the last downstream listener detaches.
 *
 * @example
 * ```ts
 * class PanelGroup extends AbstractDisposable {
 *   private readonly _onDidFocusAny = this._register(new EventMultiplexer<Panel>());
 *   private readonly _panelSubs = this._register(new DisposableMap<Panel, IDisposable>());
 *   public readonly onDidFocusPanel: Event<Panel> = this._onDidFocusAny.event;
 *
 *   public addPanel(panel: Panel): void {
 *     this._panelSubs.set(panel, this._onDidFocusAny.add(panel.onDidFocus));
 *   }
 *
 *   public removePanel(panel: Panel): void {
 *     this._panelSubs.deleteAndDispose(panel);
 *   }
 * }
 * ```
 */
export class EventMultiplexer<T> implements IDisposable {
  private readonly _emitter: Emitter<T>;
  private _hasListeners = false;
  private _events: MultiplexedEntry<T>[] = [];

  public constructor() {
    this._emitter = new Emitter<T>({
      onWillAddFirstListener: () => this._onFirstListenerAdd(),
      onDidRemoveLastListener: () => this._onLastListenerRemove(),
    });
  }

  public get event(): Event<T> {
    return this._emitter.event;
  }

  /**
   * Adds `event` to the multiplexer and returns an {@link IDisposable} that removes and unhooks
   * `event` when disposed.
   */
  public add(event: Event<T>): IDisposable {
    const entry: MultiplexedEntry<T> = { event, listener: null };
    this._events.push(entry);

    if (this._hasListeners) {
      this._hook(entry);
    }

    return toDisposable(() => {
      if (this._hasListeners) {
        this._unhook(entry);
      }

      const idx = this._events.indexOf(entry);
      if (idx !== -1) {
        this._events.splice(idx, 1);
      }
    });
  }

  private _onFirstListenerAdd(): void {
    this._hasListeners = true;
    for (const entry of this._events) {
      this._hook(entry);
    }
  }

  private _onLastListenerRemove(): void {
    this._hasListeners = false;
    for (const entry of this._events) {
      this._unhook(entry);
    }
  }

  private _hook(entry: MultiplexedEntry<T>): void {
    entry.listener = entry.event((r) => this._emitter.fire(r));
  }

  private _unhook(entry: MultiplexedEntry<T>): void {
    entry.listener?.dispose();
    entry.listener = null;
  }

  public dispose(): void {
    this._emitter.dispose();

    for (const entry of this._events) {
      entry.listener?.dispose();
    }
    this._events = [];
  }
}

interface BufferFrame {
  readonly buffers: (() => void)[];
}

/**
 * Coordinates synchronous batching across multiple wrapped events: while {@link bufferEvents} is on
 * the call stack, emissions from any event wrapped via {@link wrapEvent} are held back and flushed
 * in order as soon as the `bufferEvents` callback finishes.
 *
 * Compare with `PauseableEmitter` and `Event.buffer`:
 * - `PauseableEmitter` pauses a single emitter you own.
 * - `EventBufferer` coordinates **multiple** independent events across a synchronous transaction-like
 *   block (`bufferEvents(() => { ... })`), supports nested `bufferEvents` scopes, and optionally
 *   reduces multiple emissions of a wrapped event within one block into a single emission.
 * - `Event.buffer` queues startup events *before* the first subscriber arrives.
 *
 * Exception safety:
 * If `fn` throws inside {@link bufferEvents}, the active buffer frame is popped cleanly without
 * flushing partially accumulated callbacks, leaving the `EventBufferer` usable for future calls.
 *
 * @example
 * ```ts
 * const bufferer = new EventBufferer();
 * const onDidChangeA = bufferer.wrapEvent(emitterA.event);
 * const onDidChangeB = bufferer.wrapEvent(emitterB.event);
 *
 * bufferer.bufferEvents(() => {
 *   emitterA.fire(1); // Held back until the block completes
 *   emitterB.fire(2); // Held back until the block completes
 * });
 * // Listeners of `onDidChangeA` and `onDidChangeB` now run in order.
 * ```
 */
export class EventBufferer {
  private readonly _data: BufferFrame[] = [];

  /**
   * Wraps `event` so emissions occurring inside an active {@link bufferEvents} call are deferred
   * until that `bufferEvents` scope exits (optionally folding buffered emissions via `reduce`).
   * Outside `bufferEvents`, emissions pass straight through synchronously.
   */
  public wrapEvent<T>(event: Event<T>): Event<T>;
  public wrapEvent<T>(event: Event<T>, reduce: (last: T | undefined, event: T) => T): Event<T>;
  public wrapEvent<T, O>(
    event: Event<T>,
    reduce: (last: O | undefined, event: T) => O,
    initial: O
  ): Event<O>;
  public wrapEvent<T, O>(
    event: Event<T>,
    reduce?: (last: T | O | undefined, event: T) => T | O,
    initial?: O
  ): Event<O | T> {
    const hasInitial = arguments.length >= 3;

    return (listener, thisArgs?, disposables?) => {
      const frameItems = new WeakMap<BufferFrame, T[]>();

      return event(
        (i) => {
          const data = this._data[this._data.length - 1];

          if (!reduce) {
            if (data) {
              data.buffers.push(() => listener.call(thisArgs, i));
            } else {
              listener.call(thisArgs, i);
            }
            return;
          }

          if (!data) {
            listener.call(thisArgs, reduce(initial, i));
            return;
          }

          let items = frameItems.get(data);
          if (!items) {
            items = [i];
            frameItems.set(data, items);
            data.buffers.push(() => {
              const reduced = hasInitial
                ? items!.reduce(
                    reduce as (last: O | undefined, event: T) => O,
                    initial as O
                  )
                : items!.reduce(reduce as (last: T | undefined, event: T) => T);
              listener.call(thisArgs, reduced);
            });
          } else {
            items.push(i);
          }
        },
        undefined,
        disposables
      );
    };
  }

  /**
   * Executes `fn` synchronously while deferring all emissions from events wrapped with
   * {@link wrapEvent}, then flushes those deferred emissions in order when `fn` returns.
   *
   * Nested `bufferEvents` calls each manage their own scope and flush when their respective `fn` exits.
   */
  public bufferEvents<R = void>(fn: () => R): R {
    const data: BufferFrame = { buffers: [] };
    this._data.push(data);
    let result: R;
    try {
      result = fn();
    } finally {
      this._data.pop();
    }
    for (const flush of data.buffers) {
      flush();
    }
    return result;
  }
}
