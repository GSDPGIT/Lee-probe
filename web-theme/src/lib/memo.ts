import { Component, type FunctionComponent } from "preact"

function shallowDiffers(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  for (const k in a) if (k !== "__source" && !(k in b)) return true
  for (const k in b) if (k !== "__source" && a[k] !== b[k]) return true
  return false
}

/** Lightweight ~200B Preact component memoizer without pulling in 8KB `preact/compat`. */
export function memo<P extends object>(fn: FunctionComponent<P>): FunctionComponent<P> {
  function Memoed(this: Component<P>, props: P) {
    this.shouldComponentUpdate = (next: P) => shallowDiffers(this.props as Record<string, unknown>, next as Record<string, unknown>)
    return fn(props, this.context)
  }
  Memoed.displayName = `Memo(${fn.displayName || fn.name})`
  Memoed.prototype.isReactComponent = true
  return Memoed as unknown as FunctionComponent<P>
}
