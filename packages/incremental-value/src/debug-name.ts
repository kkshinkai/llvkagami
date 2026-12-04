/**
 * Owning instance passed to incremental values or reactions so debug names can be resolved lazily
 * as `OwnerClass.fieldName` without repeating string literals on every field.
 */
export type DebugOwner = object | undefined;

/**
 * Explicit string or lazy string provider used for diagnostic naming.
 */
export type DebugNameSource = string | (() => string | undefined);

const countPerClassName = new Map<string, number>();
const ownerIds = new WeakMap<object, string>();
const cachedNames = new WeakMap<object, string>();

/**
 * Resolves and caches human-readable diagnostic names from an explicit `name`, a reference
 * function, or an owning object's field names (adapted from VS Code `DebugNameData`).
 *
 * @internal
 */
export class DebugNameData {
  public readonly owner: DebugOwner;
  public readonly nameSource: DebugNameSource | undefined;
  public readonly referenceFn: Function | undefined;

  public constructor(
    owner: DebugOwner,
    nameSource: DebugNameSource | undefined,
    referenceFn: Function | undefined
  ) {
    this.owner = owner;
    this.nameSource = nameSource;
    this.referenceFn = referenceFn;
  }

  public getName(target: object, fallback: string): string {
    const cached = cachedNames.get(target);
    if (cached !== undefined) {
      return cached;
    }

    const computed = this._computeName(target);
    const resolved = computed !== undefined && computed.length > 0 ? computed : fallback;
    cachedNames.set(target, resolved);
    return resolved;
  }

  private _computeName(target: object): string | undefined {
    const prefix = this.owner !== undefined ? `${formatOwner(this.owner)}.` : '';

    if (this.nameSource !== undefined) {
      const explicit =
        typeof this.nameSource === 'function' ? this.nameSource() : this.nameSource;
      if (explicit !== undefined) {
        return prefix.length > 0 && explicit.length > 0 ? prefix + explicit : explicit;
      }
    }

    if (this.referenceFn !== undefined) {
      const fnName = extractFunctionName(this.referenceFn);
      if (fnName !== undefined && fnName.length > 0) {
        return prefix + fnName;
      }
    }

    if (this.owner !== undefined) {
      const key = findPropertyKey(this.owner, target);
      if (key !== undefined) {
        return prefix + key;
      }
    }

    return undefined;
  }
}

function findPropertyKey(owner: object, target: object): string | undefined {
  for (const key in owner) {
    if ((owner as Record<string, unknown>)[key] === target) {
      return key;
    }
  }
  return undefined;
}

function formatOwner(owner: object): string {
  const existing = ownerIds.get(owner);
  if (existing !== undefined) {
    return existing;
  }

  const ctorName = owner.constructor?.name;
  const className = ctorName && ctorName !== 'Object' ? ctorName : 'Object';
  const nextCount = (countPerClassName.get(className) ?? 0) + 1;
  countPerClassName.set(className, nextCount);
  const formatted = nextCount === 1 ? className : `${className}#${nextCount}`;
  ownerIds.set(owner, formatted);
  return formatted;
}

const DESCRIPTION_COMMENT_PATTERN = /\/\*\*\s*@description\s*([^*]*)\*\//;

function extractFunctionName(fn: Function): string | undefined {
  const source = Function.prototype.toString.call(fn);
  const match = DESCRIPTION_COMMENT_PATTERN.exec(source);
  if (match !== null) {
    const trimmed = match[1].trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return fn.name ? fn.name : undefined;
}
