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
- **`useMemo` tracks dependencies automatically** — No dependency array needed; the compiler statically tracks every reactive read inside `useMemo`. You can also read a reactive value's initial value inside `useMemo` without tracking it by aliasing it in the component body: `const initialValue = value`.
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

## Built for Speed & DX

### Performance

In our [reactive stress benchmark](https://reactive-benchmark.vercel.app/) ([source](./examples/galaxy-bench) — a 6-level tree of **9,331 reactive components** cascading updates every frame), Levia runs **3–4× faster than React** on average in JS frame time:

![Reactive TSX Framework Benchmark](./docs/reactive-benchmark.jpg)

On the standard [js-framework-benchmark](https://github.com/krausest/js-framework-benchmark) (keyed, lower is better), Levia runs within **5% of vanilla JS** overall and uses less memory than Solid.js and React 19:

| Benchmark | VanillaJS | **Levia 0.3** | Solid.js 1.9 | React 19 |
| :--- | ---: | ---: | ---: | ---: |
| **CPU overall (weighted geom. mean)** | `1.00×` | **`1.05×`** | `1.11×` | `1.48×` |
| Create 1,000 rows | 28.8 ms | **29.9 ms** | 29.5 ms | 37.3 ms |
| Replace 1,000 rows | 30.2 ms | **31.3 ms** | 33.0 ms | 42.3 ms |
| Partial update (every 10th) | 17.2 ms | **18.1 ms** | 18.6 ms | 23.1 ms |
| Swap rows | 20.1 ms | **20.8 ms** | 23.6 ms | 142.8 ms |
| Create 10,000 rows | 295.1 ms | **300.3 ms** | 327.9 ms | 487.3 ms |
| Clear 1,000 rows | 12.9 ms | **13.6 ms** | 15.9 ms | 23.4 ms |
| **Memory overall (geom. mean)** | `1.00×` | **`1.19×`** | `1.27×` | `2.51×` |
| Memory (1,000 rows) | 1.87 MB | **1.97 MB** | 2.67 MB | 4.34 MB |
| Bundle size (Brotli) | 2.5 kB | **7.9 kB** | 4.5 kB | 51.4 kB |
| First paint | 77.6 ms | **73.4 ms** | 73.2 ms | 261.9 ms |

<details>
<summary>Full js-framework-benchmark results (CPU, Memory, Size & First Paint)</summary>

<p align="center">
  <img src="./docs/js-framework-benchmark.jpg" alt="Full js-framework-benchmark results" width="520" />
</p>

</details>

*Measured on Apple M2 Pro · Chrome 159.*

### Live Refresh (HMR)

`@levia/vite-plugin` ships with all the HMR capabilities you expect — and goes even further:

| Scenario | Levia | React Fast Refresh |
| :--- | :---: | :---: |
| Keep component state when editing text, styles, props, or event handlers | ✅ | ✅ |
| Keep live DOM nodes (input text, cursor, focus & CSS animations) | ✅ | ✅ |
| Hot-reload imported child components without a full page reload | ✅ | ✅ |
| Keep dynamic list items & per-row state across edits | ✅ | ✅ |
| Keep unchanged resources (`useResource`) alive without re-running setup/cleanup | ✅ | ✅ |
| Editing a `useState` initial value resets just that state (leaving others untouched) | ✅ | ❌ |
| Keep state when reordering, adding, or removing hooks | ✅ | ❌ |
| Re-run `useEffect` immediately when its body changes (skipping unchanged ones) | ✅ | ❌ |

Try it in [examples/hmr-playground](./examples/hmr-playground).

## Limitations

Because Levia compiles your component tree ahead-of-time into flat columnar tables, a few React patterns work differently or are not yet supported:

- **No early returns in components** — Components must have a single top-level `return` statement.
- **Recursive components are not yet supported** — Static compile-time table flattening currently requires an acyclic component graph (self-referencing tables are planned).
- **Dynamic lists use `useList` + `<List>`** — Instead of calling `.map()` on a state array, declare dynamic collections with `useList()` and render them with `<List of={...}>`.
- **Explicit type annotations on `useState` / `useMemo`** — Provide explicit generic types (`useState<number>(0)`, `useMemo<number>(...)`) so the compiler can allocate the right typed-array column.
- **No dynamic JSX** — JSX compiles ahead-of-time into static table structures rather than runtime VNodes. Dynamic component tags (`const Tag = ...; <Tag />`) and constructing or passing JSX as runtime values (`let el = <div />; if (cond) el = ...`) are not supported.
