import path from "node:path";
import { defineConfig } from "vite";
import { levia } from "@levia/vite-plugin";
import { dom } from "@levia/dom/compiler";

export default defineConfig({
  root: path.resolve(__dirname, "levia"),
  base: "./",
  server: {
    port: 5173,
  },
  build: {
    outDir: path.resolve(__dirname, "dist/levia"),
    emptyOutDir: true,
  },
  plugins: [
    levia({
      backend: dom(),
    }),
  ],
  resolve: {
    alias: {
      "levia-js": path.resolve(
        __dirname,
        "../../packages/runtime/src/index.ts",
      ),
      "@levia/dom": path.resolve(__dirname, "../../packages/dom/src/index.ts"),
    },
  },
});
