# Levia

Levia (列维) is a compiler that turns your whole app written in declarative TSX into a static in-memory database. By running updates in tight typed-array loops, it unlocks V8 JIT optimization — making it blazing fast with zero GC.

## A Quick Look

```tsx
import { useMemo, useSource } from "levia-js";
import { render } from "@levia/dom";

function Counter() {
  const count = useSource<number>(0);

  // Reactive dependencies are tracked automatically at compile time.
  const doubled = useMemo<number>(() => count * 2);

  return <button onClick={() => { count.next = count + 1; }}>{doubled}</button>;
}

render(() => Counter(), document.getElementById("app")!);
```

Levia feels familiar if you know React Hooks, with a few important differences:

- **Components run once** — No re-renders and no runtime closures.
- **`useSource` syntax** — Read `count` directly as a value, and stage updates for the next pass with `count.next = count + 1`.
- **`useMemo` tracks dependencies automatically** — No dependency array needed; the compiler statically tracks every reactive read inside `useMemo`.
- **`useEffect` takes an explicit `[deps]` array** — Like React, you pass `[deps]`, and the compiler verifies at compile time that every entry is reactive. As a deliberate trade-off, `useEffect` has no cleanup return — external resources (timers, listeners, WebSockets) are isolated into `useResource(create, dispose)`. Keeping `useEffect` free of untracked lifecycles enables compiler optimizations such as hook fusion and semantics-preserving reordering for higher update throughput.
- **Rules of Hooks still apply** — Hooks must be called unconditionally at the top level of a component, just like React.
- **Static vs. Reactive Props** — Levia explicitly distinguishes mount-time immutable props from reactive props (`Reactive<T>`). This makes data flow clearer and lets the compiler optimize both: static props become one-time mount locals, while reactive props compile directly into pointers to the upstream data source.
- **No virtual DOM** — The entire app compiles into a static in-memory database: `useSource` and `useMemo` become table columns, dynamic child components become cross-table pointers, and `useEffect` compiles into database triggers watching their dependency columns.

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

```json
// tsconfig.json
{
  "compilerOptions": {
    "jsx": "preserve",
    "jsxImportSource": "@levia/dom"
  }
}
```
