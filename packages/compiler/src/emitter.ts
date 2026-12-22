/**
 * Structured slotted ESM emitter for the Levia compiler.
 *
 * Keeps module imports, module prelude, backend module initializers, and generated
 * streaming-database sections in independent slots so serialization never relies on
 * post-hoc regex splicing — and provides a single clean seam for Source Maps later.
 */
export class CodeEmitter {
  private readonly importsBySpec = new Map<string, Set<string>>();
  private readonly moduleInits = new Set<string>();
  private preludeCode = "";
  private readonly bodyLines: string[] = [];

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

  line(text = ""): void {
    this.bodyLines.push(text);
  }

  lines(items: readonly string[]): void {
    for (const item of items) {
      this.bodyLines.push(item);
    }
  }

  /**
   * Expose the backing body buffer for tight inner loops that push many lines.
   */
  get buffer(): string[] {
    return this.bodyLines;
  }

  toCode(): string {
    const sections: string[] = [];
    const importLines: string[] = [];
    // Emit "levia-js" first for deterministic, readable output, then other specifiers sorted.
    const specs = [...this.importsBySpec.keys()].sort((a, b) => {
      if (a === "levia-js") return -1;
      if (b === "levia-js") return 1;
      return a.localeCompare(b);
    });
    for (const spec of specs) {
      const set = this.importsBySpec.get(spec)!;
      if (set.size === 0) continue;
      const sorted = [...set].sort().join(", ");
      importLines.push(`import { ${sorted} } from ${JSON.stringify(spec)};`);
    }
    if (importLines.length > 0) {
      sections.push(importLines.join("\n"));
    }
    if (this.preludeCode) {
      sections.push(this.preludeCode);
    }
    if (this.moduleInits.size > 0) {
      sections.push([...this.moduleInits].join("\n"));
    }
    const body = this.bodyLines.join("\n").replace(/^\n+/, "");
    if (body) {
      sections.push(body);
    }
    return sections.join("\n\n");
  }
}
