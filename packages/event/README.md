# Llvkagami Event

Synchronous typed event emitter and combinators for TypeScript.

## Install

```bash
npm install @llvkagami/event
```

## Overview

- **Core**: `Event`, `Event.None`, `Emitter`, `EmitterOptions`, `EventDeliveryQueue`, `createEventDeliveryQueue`
- **Synchronous combinators**: `Event.once`, `Event.onceIf`, `Event.runAndSubscribe`, `Event.forward`, `Event.map`, `Event.filter`, `Event.forEach`, `Event.signal`, `Event.any`, `Event.reduce`, `Event.latch`, `Event.split`, `Event.toPromise`, `Event.fromDOMEventEmitter`, `Event.fromNodeEventEmitter`
- **Timed & buffered combinators**: `MicrotaskDelay`, `Event.defer`, `Event.debounce`, `Event.throttle`, `Event.accumulate`, `Event.buffer`
- **Specialized emitters**: `PauseableEmitter`, `DebounceEmitter`, `MicrotaskEmitter`
- **Routing & multiplexing**: `Relay`, `EventMultiplexer`, `EventBufferer`

Detailed lifecycle contracts, lazy-activation semantics, reentrancy guarantees, caveats, and examples are documented in the JSDoc comments shipped with the type declarations.

## Example

```ts
import { Emitter, type Event } from '@llvkagami/event';
import { AbstractDisposable } from '@llvkagami/lifecycle';

class SelectionModel extends AbstractDisposable {
  private readonly _onDidChange = this._register(new Emitter<readonly string[]>());
  public readonly onDidChange: Event<readonly string[]> = this._onDidChange.event;

  public setSelection(ids: readonly string[]): void {
    this._onDidChange.fire(ids);
  }
}
```

## License

[MIT](../../LICENSE)

Derived from [Visual Studio Code](https://github.com/microsoft/vscode) (`src/vs/base/common/event.ts`), Copyright (c) Microsoft Corporation, licensed under the MIT License.
