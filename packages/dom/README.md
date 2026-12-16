# @levia/dom

Zero-overhead DOM compiler backend (`@levia/dom/compiler`), runtime helpers (`render`, `template`, `delegateEvents`, `swapNodes`), and JSX types (`@levia/dom/jsx-runtime`) for [Levia](https://github.com/Mutefish0/levia).

## Usage

```ts
// vite.config.ts
import { defineConfig } from "vite";
import { levia } from "@levia/vite-plugin";
import { dom } from "@levia/dom/compiler";

export default defineConfig({
  plugins: [levia({ backend: dom() })],
});
```

```ts
// src/main.ts
import { render } from "@levia/dom";
import { App } from "./App.tsx";

const dispose = render(() => App(), document.getElementById("app")!);
```
