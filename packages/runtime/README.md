# Levia

> Reactive TSX. Raw performance. The compiler handles the rest.

Levia is a compiler that turns your whole app written in declarative TSX into a static in-memory columnar database. By running updates in tight typed-array loops with zero-overhead renderer backends, it unlocks V8 JIT optimization with minimal GC.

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

## Links

- GitHub: https://github.com/Mutefish0/levia
- License: MIT
