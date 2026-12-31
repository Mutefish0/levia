import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HmrContext, ModuleNode, Plugin } from "vite";
import { levia, resolveLeviaImport } from "../index.ts";

const tempDirs: string[] = [];

function createTempProject(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "levia-vite-plugin-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, "utf8");
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function callTransform(
  plugin: Plugin,
  code: string,
  id: string,
  addWatchFile = vi.fn(),
) {
  const hook = plugin.transform;
  const fn = typeof hook === "function" ? hook : hook?.handler;
  if (!fn) throw new Error("Expected transform hook");
  return fn.call({ addWatchFile } as never, code, id);
}

function callHandleHotUpdate(plugin: Plugin, ctx: HmrContext) {
  const hook = plugin.handleHotUpdate;
  const fn = typeof hook === "function" ? hook : hook?.handler;
  if (!fn) throw new Error("Expected handleHotUpdate hook");
  return fn.call({} as never, ctx);
}

describe("@levia/vite-plugin", () => {
  it("compiles a single Levia TSX component", () => {
    const dir = createTempProject({
      "App.tsx": `
        import { useAtom } from "levia-js";
        export function App() {
          const count = useAtom(0);
          return <div data-count={count.value} />;
        }
      `,
    });
    const entry = path.join(dir, "App.tsx");
    const source = fs.readFileSync(entry, "utf8");

    const plugin = levia();
    const res = callTransform(plugin, source, entry);

    expect(res).not.toBeNull();
    expect(typeof res).toBe("object");
    const output = (res as { code: string; map: null }).code;
    expect(output).toContain("levia-js");
    expect(output).toContain("export function App(");
    expect((res as { map: { version: number; sources: string[] } }).map).toMatchObject({
      version: 3,
    });
  });

  it("passes through non-Levia TSX, virtual modules, and node_modules", () => {
    const plugin = levia();

    // Virtual module
    expect(callTransform(plugin, "export const x = 1;", "\0virtual:foo.tsx")).toBeNull();

    // Non-tsx file
    expect(callTransform(plugin, "export const x = 1;", "/app/src/util.ts")).toBeNull();

    // node_modules
    expect(
      callTransform(
        plugin,
        `export function App() { return <div />; }`,
        "/app/node_modules/pkg/App.tsx",
      ),
    ).toBeNull();

    // Plain TSX without any Levia component
    expect(
      callTransform(
        plugin,
        `export const helper = (a: number) => a + 1;`,
        "/app/src/helper.tsx",
      ),
    ).toBeNull();
  });

  it("respects include and exclude filter patterns (RegExp and glob)", () => {
    const source = `
      import { useAtom } from "levia-js";
      export function App() {
        const count = useAtom(0);
        return <div data-count={count.value} />;
      }
    `;

    const scopedByRegex = levia({ include: /\/src\/levia\/.*\.tsx$/ });
    expect(callTransform(scopedByRegex, source, "/repo/src/react/App.tsx")).toBeNull();
    expect(callTransform(scopedByRegex, source, "/repo/src/levia/App.tsx")).not.toBeNull();

    const scopedByGlob = levia({
      include: ["**/levia/**/*.tsx"],
      exclude: ["**/levia/ignored/**"],
    });
    expect(callTransform(scopedByGlob, source, "/repo/src/levia/App.tsx")).not.toBeNull();
    expect(
      callTransform(scopedByGlob, source, "/repo/src/levia/ignored/App.tsx"),
    ).toBeNull();
  });

  it("compiles multi-file Levia components, watches child TSX, and keeps utility .ts imports", () => {
    const dir = createTempProject({
      "utils/math.ts": `export function double(n: number) { return n * 2; }`,
      "components/Badge.tsx": `
        import { double } from "../utils/math";
        export function Badge(props: { value: number }) {
          return <span data-v={double(props.value)} />;
        }
      `,
      "App.tsx": `
        import { useAtom } from "levia-js";
        import { Badge } from "./components/Badge";
        export function App() {
          const n = useAtom(1);
          return (
            <div>
              <Badge value={n.value} />
            </div>
          );
        }
      `,
    });

    const entry = path.join(dir, "App.tsx");
    const child = path.join(dir, "components/Badge.tsx");
    const util = path.join(dir, "utils/math.ts");
    const addWatchFile = vi.fn();

    const plugin = levia();
    const res = callTransform(
      plugin,
      fs.readFileSync(entry, "utf8"),
      entry,
      addWatchFile,
    ) as { code: string };

    expect(res).not.toBeNull();
    // Child TSX component is watched for changes
    expect(addWatchFile).toHaveBeenCalledTimes(1);
    expect(addWatchFile.mock.calls[0][0].replace(/\\/g, "/")).toBe(
      child.replace(/\\/g, "/"),
    );
    // Utility .ts import is preserved as ESM import with resolved path (not inlined)
    expect(res.code).toContain(util.replace(/\\/g, "/"));
    expect(res.code).not.toContain("return n * 2");
  });

  it("invalidates affected entry modules and refreshes cache on child HMR update", () => {
    const dir = createTempProject({
      "Child.tsx": `
        export function Child(props: { v: number }) {
          return <span data-tag="v1" data-v={props.v} />;
        }
      `,
      "App.tsx": `
        import { useAtom } from "levia-js";
        import { Child } from "./Child";
        export function App() {
          const v = useAtom(1);
          return <Child v={v.value} />;
        }
      `,
    });

    const entry = path.join(dir, "App.tsx");
    const child = path.join(dir, "Child.tsx");
    const plugin = levia();

    const first = callTransform(
      plugin,
      fs.readFileSync(entry, "utf8"),
      entry,
    ) as { code: string };
    expect(first.code).toContain('"v1"');

    // Edit Child.tsx on disk
    fs.writeFileSync(
      child,
      `
        export function Child(props: { v: number }) {
          return <span data-tag="v2" data-v={props.v} />;
        }
      `,
      "utf8",
    );

    const entryMod = { id: entry } as ModuleNode;
    const childMod = { id: child } as ModuleNode;
    const invalidateModule = vi.fn();
    const getModulesByFile = vi.fn((file: string) =>
      file.replace(/\\/g, "/") === entry.replace(/\\/g, "/")
        ? new Set([entryMod])
        : undefined,
    );

    const hmrResult = callHandleHotUpdate(plugin, {
      file: child,
      modules: [childMod],
      server: {
        moduleGraph: {
          getModulesByFile,
          invalidateModule,
        },
      },
    } as unknown as HmrContext);

    expect(invalidateModule).toHaveBeenCalledWith(entryMod);
    expect(hmrResult).toEqual([childMod, entryMod]);

    // Re-transforming App.tsx now picks up the updated Child.tsx (cache evicted)
    const second = callTransform(
      plugin,
      fs.readFileSync(entry, "utf8"),
      entry,
    ) as { code: string };
    expect(second.code).toContain('"v2"');
    expect(second.code).not.toContain('"v1"');
  });

  it("resolves relative .tsx, .ts, index.tsx, and .js->.tsx imports", () => {
    const dir = createTempProject({
      "App.tsx": "",
      "Leaf.tsx": "",
      "dir/index.tsx": "",
      "helper.ts": "",
    });
    const entry = path.join(dir, "App.tsx");

    expect(resolveLeviaImport(entry, "./Leaf")).toBe(
      path.join(dir, "Leaf.tsx").replace(/\\/g, "/"),
    );
    expect(resolveLeviaImport(entry, "./Leaf.js")).toBe(
      path.join(dir, "Leaf.tsx").replace(/\\/g, "/"),
    );
    expect(resolveLeviaImport(entry, "./dir")).toBe(
      path.join(dir, "dir/index.tsx").replace(/\\/g, "/"),
    );
    expect(resolveLeviaImport(entry, "./helper")).toBe(
      path.join(dir, "helper.ts").replace(/\\/g, "/"),
    );
    expect(resolveLeviaImport(entry, "levia-js")).toBeNull();
  });

  it("enables dev partition heuristic and HMR glue in serve mode and omits HMR in build mode", () => {
    const dir = createTempProject({
      "App.tsx": `
        import { useState, type Reactive } from "levia-js";
        function Leaf(props: { v: Reactive<number> }) {
          return <span data-v={props.v} />;
        }
        export function App() {
          const [v, setV] = useState<number>(1);
          return (
            <div onClick={() => setV(v + 1)}>
              <Leaf v={v} />
            </div>
          );
        }
      `,
    });
    const entry = path.join(dir, "App.tsx");
    const source = fs.readFileSync(entry, "utf8");

    // serve mode (default): dev partition splits Leaf into its own table + emits HMR glue
    const devPlugin = levia();
    const devRes = callTransform(devPlugin, source, entry) as { code: string };
    expect(devRes.code).toContain("import.meta.hot");
    expect(devRes.code).toContain("__levia_hmr_snapshot");
    expect(devRes.code.match(/createTable\(/g)?.length).toBe(2);

    // build mode: prod heuristic keeps tiny Leaf merged + omits HMR glue
    const prodPlugin = levia();
    const configResolved = prodPlugin.configResolved;
    const cfgFn =
      typeof configResolved === "function"
        ? configResolved
        : configResolved?.handler;
    cfgFn?.call({} as never, { command: "build" } as never);

    const prodRes = callTransform(prodPlugin, source, entry) as { code: string };
    expect(prodRes.code).not.toContain("import.meta.hot");
    expect(prodRes.code).not.toContain("__levia_hmr_snapshot");
    expect(prodRes.code.match(/createTable\(/g)?.length).toBe(1);
  });
});
