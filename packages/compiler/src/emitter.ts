import { walk } from "estree-walker";
import {
  b,
  LineIndex,
  parseJsStmts,
  printAst,
  type AstNode,
  type SourceLoc,
} from "./ast-builder.js";

/**
 * Structured ESTree AST emitter for the Levia compiler.
 *
 * Keeps module imports, module prelude, backend module initializers, and generated
 * streaming-database statements in independent AST slots and prints the final
 * ESTree Program in one pass via `esrap` with full V3 SourceMap support.
 */
export class CodeEmitter {
  private readonly importsBySpec = new Map<string, Set<string>>();
  private readonly moduleInits = new Set<string>();
  private preludeCode = "";
  private readonly bodyStmts: AstNode[] = [];
  private readonly bodyLines: string[] = [];
  private readonly lineLocs = new Map<number, SourceLoc>();

  addImport(specifier: string, ...names: string[]): void {
    let set = this.importsBySpec.get(specifier);
    if (!set) {
      set = new Set();
      this.importsBySpec.set(specifier, set);
    }
    for (const name of names) {
      if (name) set.add(name);
    }
  }

  addRuntimeImport(...names: string[]): void {
    this.addImport("levia-js", ...names);
  }

  addModuleInit(statement: string): void {
    if (statement) this.moduleInits.add(statement);
  }

  setPrelude(code: string | undefined): void {
    this.preludeCode = code ? code.trim() : "";
  }

  stmt(node: AstNode): void {
    this.flushPendingLines();
    this.bodyStmts.push(node);
  }

  stmts(nodes: readonly AstNode[]): void {
    this.flushPendingLines();
    for (let i = 0; i < nodes.length; i++) {
      this.bodyStmts.push(nodes[i]);
    }
  }

  line(text = "", loc?: SourceLoc): void {
    const startIdx = this.bodyLines.length;
    this.bodyLines.push(text);
    if (loc) {
      const subLines = text.split("\n");
      for (let i = 0; i < subLines.length; i++) {
        this.lineLocs.set(startIdx + i, loc);
      }
    }
  }

  lines(items: readonly string[], loc?: SourceLoc): void {
    for (const item of items) {
      this.line(item, loc);
    }
  }

  get buffer(): string[] {
    return this.bodyLines;
  }

  private flushPendingLines(): void {
    if (this.bodyLines.length === 0) return;
    // Expand any multi-line strings so 0-based line indices align 1:1 with `raw`
    const flatLines: string[] = [];
    const flatLocs = new Map<number, SourceLoc>();
    for (let i = 0; i < this.bodyLines.length; i++) {
      const loc = this.lineLocs.get(i);
      const parts = this.bodyLines[i].split("\n");
      for (let j = 0; j < parts.length; j++) {
        if (loc) flatLocs.set(flatLines.length, loc);
        flatLines.push(parts[j]);
      }
    }
    const raw = flatLines.join("\n");
    this.bodyLines.length = 0;
    this.lineLocs.clear();
    if (raw.trim()) {
      const stmts = parseJsStmts(raw);
      if (flatLocs.size > 0) {
        const idx = new LineIndex(raw);
        for (const st of stmts) {
          walk(st as any, {
            enter(node: any) {
              if (typeof node.start === "number") {
                const pos = idx.positionAt(node.start);
                const mapped = flatLocs.get(pos.line - 1);
                if (mapped) {
                  node.loc = mapped;
                }
              }
            },
          });
        }
      }
      this.bodyStmts.push(...stmts);
    }
  }

  toProgram(): AstNode {
    this.flushPendingLines();
    const programBody: AstNode[] = [];

    // 1. Imports ("levia-js" first, then sorted specifiers)
    const specs = [...this.importsBySpec.keys()].sort((a, bSpec) => {
      if (a === "levia-js") return -1;
      if (bSpec === "levia-js") return 1;
      return a.localeCompare(bSpec);
    });
    for (const spec of specs) {
      const set = this.importsBySpec.get(spec)!;
      if (set.size === 0) continue;
      programBody.push(b.importDecl(spec, [...set].sort()));
    }

    // 2. Module prelude (user constants / helper functions / non-Levia imports)
    if (this.preludeCode) {
      programBody.push(...parseJsStmts(this.preludeCode));
    }

    // 3. Backend module initializers
    if (this.moduleInits.size > 0) {
      programBody.push(...parseJsStmts([...this.moduleInits].join("\n")));
    }

    // 4. Generated streaming-database statements
    for (let i = 0; i < this.bodyStmts.length; i++) {
      programBody.push(this.bodyStmts[i]);
    }

    return b.program(programBody);
  }

  toResult(opts?: {
    sourceMapSource?: string;
    sourceMapContent?: string;
  }): { code: string; map: any } {
    return printAst(this.toProgram(), opts);
  }

  toCode(): string {
    return this.toResult().code;
  }
}
