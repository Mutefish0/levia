import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  root: path.resolve(__dirname, "react"),
  base: "./",
  server: {
    port: 5174,
  },
  build: {
    outDir: path.resolve(__dirname, "dist/react"),
    emptyOutDir: true,
  },
  plugins: [react()],
});
