# Levia

Levia (列维) is a compiler that turns your entire declarative TSX app into flat typed-array tables — no virtual DOM, no component instances. Reactive updates run as tight loops over contiguous memory, unlocking V8 JIT optimization for raw performance with zero GC overhead.

## A Quick Look

```tsx
import { useMemo, useState } from "levia-js";
import { render } from "@levia/dom";

function Counter() {
  const [count, setCount] = useState<number>(0);

  // Reactive dependencies are tracked automatically at compile time.
  const doubled = useMemo<number>(() => count * 2);

  return <button onClick={() => setCount(count + 1)}>{doubled}</button>;
}

render(() => Counter(), document.getElementById("app")!);
```

Levia feels familiar if you know React Hooks, with a few important differences:

- **Components run once** — No re-renders and no stale closures.
- **`useState` works like React’s, without stale closures** — Reading `count` always returns the latest committed value (compiled to a direct lookup like `someTable.cols.count[index]`).
- **`useMemo` tracks dependencies automatically** — No dependency array needed; the compiler statically tracks every reactive read inside `useMemo`.
- **`useEffect` takes an explicit, non-empty `[deps]` array** — The compiler verifies at compile time that every entry is reactive. `useEffect` intentionally has no cleanup return, avoiding per-update closure allocations and keeping resource lifecycles isolated in `useResource`.
- **Rules of Hooks still apply** — Hooks must be called unconditionally at the top level of a component, just like React.
- **Static vs. Reactive Props** — Levia distinguishes mount-time immutable props from reactive props (`Reactive<T>`): static props become one-time locals, while reactive props compile to direct upstream pointers.
- **No virtual DOM** — Your app compiles into flat columnar tables: `useState` and `useMemo` become typed-array columns, dynamic child components become cross-table pointers, and `useEffect` compiles into reactive triggers watching their dependency columns.
- **External side effects live in `useResource`** — Timers, listeners, WebSockets, and other managed resources are isolated in `useResource(create, dispose)`, tying setup and cleanup directly to the component lifecycle.

## Quick Start

### 1. Install

```bash
npm install levia-js @levia/dom
npm install -D @levia/vite-plugin
```

### 2. Configure Vite

```ts
// vite.config.ts
import { defineConfig } from "vite";
import { levia } from "@levia/vite-plugin";
import { dom } from "@levia/dom/compiler";

export default defineConfig({
  plugins: [levia({ backend: dom() })],
});
```

### 3. Configure TypeScript

```jsonc
// tsconfig.json
{
  "compilerOptions": {
    "jsx": "react-jsx",
    "jsxImportSource": "@levia/dom",
  },
}
```

See [examples/counter](./examples/counter) for a complete runnable project.
