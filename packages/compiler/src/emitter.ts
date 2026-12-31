import {
  b,
  parseJsStmts,
  printAst,
  type AstNode,
} from "./ast-builder.js";

/**
 * Pure ESTree AST emitter for the Levia compiler.
 *
 * Keeps module imports, module prelude, backend module initializers, and generated
 * streaming-database statements in independent AST slots and prints the final
 * ESTree Program in one pass via `esrap` with V3 SourceMap support.
 */
export class CodeEmitter {
  private readonly importsBySpec = new Map<string, Set<string>>();
  private readonly moduleInits = new Set<string>();
  private preludeCode = "";
  private readonly bodyStmts: AstNode[] = [];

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
    this.bodyStmts.push(node);
  }

  stmts(nodes: readonly AstNode[]): void {
    for (let i = 0; i < nodes.length; i++) {
      this.bodyStmts.push(nodes[i]);
    }
  }

  toProgram(): AstNode {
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
    sourceMapSources?: Record<string, string>;
  }): { code: string; map: any } {
    return printAst(this.toProgram(), opts);
  }

  toCode(): string {
    return this.toResult().code;
  }
}
