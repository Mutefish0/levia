# @levia/vite-plugin

Vite plugin for whole-program [Levia](https://github.com/Mutefish0/levia) TSX compilation, pluggable compiler backends, and HMR.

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
