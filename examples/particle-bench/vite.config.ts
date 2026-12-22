import path from "node:path";
import { defineConfig, transformWithEsbuild, type Plugin } from "vite";
import solidPlugin from "vite-plugin-solid";
import { levia } from "@levia/vite-plugin";

function reactTsxPlugin(): Plugin {
  return {
    name: "vite-plugin-react-tsx-scoped",
    enforce: "pre",
    async transform(code, id) {
      const [filepath] = id.split("?", 1);
      if (!/\/src\/react\/.*\.tsx$/.test(filepath)) return null;
      const result = await transformWithEsbuild(code, filepath, {
        loader: "tsx",
        jsx: "automatic",
        jsxImportSource: "react",
      });
      return {
        code: result.code,
        map: result.map,
      };
    },
  };
}

export default defineConfig({
  plugins: [
    levia({
      include: /\/src\/levia\/.*\.tsx$/,
    }),
    reactTsxPlugin(),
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
