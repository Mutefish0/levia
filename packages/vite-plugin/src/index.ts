import fs from "node:fs";
import path from "node:path";
import type { HmrContext, ModuleNode, Plugin } from "vite";
import {
  compileProjectFromLoader,
  createDevPartitionHeuristic,
  parseModule,
  type CompilerBackend,
  type ParsedModule,
  type PartitionHeuristic,
  type PartitionHeuristicOptions,
} from "@levia/compiler";

export type FilterPattern = RegExp | string | readonly (RegExp | string)[];

export interface LeviaPluginOptions {
  /** Pluggable Fiber-tree partitioning heuristic, options, or `false` to disable. */
  partitionHeuristic?: PartitionHeuristic | PartitionHeuristicOptions | false;
  /**
   * Files to include for Levia compilation.
   * Defaults to all `.tsx` files outside `node_modules`.
   */
  include?: FilterPattern;
  /**
   * Files to exclude from Levia compilation.
   * Always excludes `node_modules` by default.
   */
  exclude?: FilterPattern;
  /**
   * Optional pluggable renderer codegen backend (e.g. `dom()` from `@levia/dom/compiler`).
   * When omitted, falls back to the generic `HostAdapter` backend.
   */
  backend?: CompilerBackend;
  /**
   * Emit local `const` bindings for reactive reads inside useEffect/useMemo/events
   * so Chrome DevTools hover/watch/console inspection works seamlessly.
   * Defaults to `true` in `vite` dev server (`serve`) and `false` in `vite build`.
   */
  debugLocals?: boolean;
  /**
   * Emit state-preserving `import.meta.hot` HMR glue (using `stableTableKey` snapshots).
   * Defaults to `true` in `vite` dev server (`serve`) and `false` in `vite build`.
   */
  hmr?: boolean;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/");
}

function globToRegExp(glob: string): RegExp {
  const normalized = normalizePath(glob);
  let re = "";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  return new RegExp(`^${re}$`);
}

function toMatchers(pattern?: FilterPattern): RegExp[] {
  if (!pattern) return [];
  const list = Array.isArray(pattern) ? pattern : [pattern];
  return list.map((item) =>
    item instanceof RegExp ? item : globToRegExp(item),
  );
}

function createFilter(
  include?: FilterPattern,
  exclude?: FilterPattern,
): (filepath: string) => boolean {
  const includeMatchers = toMatchers(include);
  const excludeMatchers = toMatchers(exclude);

  return (filepath: string): boolean => {
    const norm = normalizePath(filepath);
    if (norm.includes("/node_modules/")) return false;
    if (excludeMatchers.some((re) => re.test(norm))) return false;
    if (includeMatchers.length > 0) {
      return includeMatchers.some((re) => re.test(norm));
    }
    return norm.endsWith(".tsx");
  };
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function resolveLeviaImport(
  fromFile: string,
  specifier: string,
): string | null {
  if (!specifier.startsWith(".") && !path.isAbsolute(specifier)) {
    return null;
  }

  const base = path.isAbsolute(specifier)
    ? specifier
    : path.resolve(path.dirname(fromFile), specifier);

  const candidates = [
    base,
    `${base}.tsx`,
    `${base}.ts`,
    path.join(base, "index.tsx"),
    path.join(base, "index.ts"),
  ];

  // Support TypeScript NodeNext/Bundler `.js` / `.jsx` import specifiers pointing to `.ts` / `.tsx`.
  if (base.endsWith(".js") || base.endsWith(".jsx")) {
    const stem = base.replace(/\.jsx?$/, "");
    candidates.push(`${stem}.tsx`, `${stem}.ts`);
  }

  for (const candidate of candidates) {
    if (isFile(candidate)) {
      return normalizePath(candidate);
    }
  }

  return null;
}

export function levia(options: LeviaPluginOptions = {}): Plugin {
  const shouldTransform = createFilter(options.include, options.exclude);
  const moduleCache = new Map<string, ParsedModule>();
  const entryToDeps = new Map<string, Set<string>>();
  const depToEntries = new Map<string, Set<string>>();
  let viteMode: "serve" | "build" = "serve";

  function updateDependencyGraph(entryFile: string, deps: readonly string[]) {
    const prevDeps = entryToDeps.get(entryFile);
    if (prevDeps) {
      for (const oldDep of prevDeps) {
        const entries = depToEntries.get(oldDep);
        if (entries) {
          entries.delete(entryFile);
          if (entries.size === 0) depToEntries.delete(oldDep);
        }
      }
    }

    const nextDeps = new Set(deps.map(normalizePath));
    entryToDeps.set(entryFile, nextDeps);
    for (const dep of nextDeps) {
      let entries = depToEntries.get(dep);
      if (!entries) {
        entries = new Set();
        depToEntries.set(dep, entries);
      }
      entries.add(entryFile);
    }
  }

  return {
    name: "vite-plugin-levia",
    enforce: "pre",

    configResolved(config) {
      viteMode = config.command;
    },

    buildStart() {
      moduleCache.clear();
      entryToDeps.clear();
      depToEntries.clear();
      options.backend?.onBuildStart?.({ mode: viteMode });
    },

    transformIndexHtml: {
      order: "post",
      handler(html) {
        if (options.backend?.transformDocument) {
          return options.backend.transformDocument(html);
        }
        return html;
      },
    },

    transform(code, id) {
      if (id.startsWith("\0")) return null;
      const [rawPath] = id.split("?", 1);
      if (!rawPath) return null;

      const filepath = normalizePath(rawPath);
      if (!shouldTransform(filepath)) return null;

      // Always parse the incoming `code` for the active entry so edits are reflected immediately.
      const parsedEntry = parseModule(code, filepath);
      moduleCache.set(filepath, parsedEntry);

      // Cleanly pass through `.tsx` files that declare no Levia components
      // (allows coexisting with React/Solid/plain TSX plugins).
      if (parsedEntry.components.length === 0) {
        return null;
      }

      const isDev = viteMode === "serve";
      const partitionHeuristic =
        options.partitionHeuristic !== undefined
          ? options.partitionHeuristic
          : isDev
            ? createDevPartitionHeuristic()
            : undefined;

      const result = compileProjectFromLoader(filepath, {
        partitionHeuristic,
        backend: options.backend,
        debugLocals: options.debugLocals ?? isDev,
        hmr: options.hmr ?? isDev,
        moduleCache,
        inlineNonComponentFiles: false,
        readFile(targetPath) {
          const normTarget = normalizePath(targetPath);
          if (normTarget === filepath) return code;
          return fs.readFileSync(targetPath, "utf8");
        },
        resolveImport(fromFile, specifier) {
          return resolveLeviaImport(fromFile, specifier);
        },
      });

      const deps = result.dependencies ?? [filepath];
      updateDependencyGraph(filepath, deps);

      for (const dep of deps) {
        const normDep = normalizePath(dep);
        if (normDep !== filepath) {
          this.addWatchFile(dep);
        }
      }

      return {
        code: result.code,
        map: result.map ?? null,
      };
    },

    handleHotUpdate(ctx: HmrContext) {
      const changedFile = normalizePath(ctx.file);
      moduleCache.delete(changedFile);

      const affectedEntries = depToEntries.get(changedFile);
      if (!affectedEntries || affectedEntries.size === 0) {
        return;
      }

      const entryModules = new Set<ModuleNode>();
      let hasExternalEntry = false;

      for (const entryFile of affectedEntries) {
        if (entryFile === changedFile) continue;
        const entryMods = ctx.server.moduleGraph.getModulesByFile(entryFile);
        if (!entryMods) continue;
        for (const mod of entryMods) {
          ctx.server.moduleGraph.invalidateModule(mod);
          entryModules.add(mod);
          hasExternalEntry = true;
        }
      }

      if (hasExternalEntry) {
        // Only propagate to self-accepting Levia entry modules (not the child file itself,
        // which has no import.meta.hot.accept and would trigger a full-page reload on error).
        return Array.from(entryModules);
      }
      return;
    },
  };
}

export default levia;
