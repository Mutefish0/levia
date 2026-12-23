import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import solidPlugin from "vite-plugin-solid";
import { levia } from "@levia/vite-plugin";
import { dom } from "@levia/dom/compiler";

export default defineConfig({
  base: "./",
  plugins: [
    levia({
      backend: dom(),
      include: /\/src\/levia\/.*\.tsx$/,
    }),
    react({
      include: /\/src\/react\/.*\.tsx$/,
      babel: {
        plugins: [["babel-plugin-react-compiler", {}]],
      },
    }),
    solidPlugin({
      include: ["**/solid/**/*.tsx"],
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
