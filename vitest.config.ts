import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "levia-js": path.resolve(import.meta.dirname, "packages/runtime/src/index.ts"),
      "@levia/dom/compiler": path.resolve(import.meta.dirname, "packages/dom/src/compiler.ts"),
      "@levia/dom": path.resolve(import.meta.dirname, "packages/dom/src/index.ts"),
      "@levia/compiler": path.resolve(import.meta.dirname, "packages/compiler/src/index.ts"),
      "@levia/vite-plugin": path.resolve(import.meta.dirname, "packages/vite-plugin/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["packages/*/src/**/*.test.ts", "packages/*/tests/**/*.test.ts"],
  },
});
