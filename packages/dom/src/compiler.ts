import type {
  BackendEmitContext,
  CommitBatchContext,
  CommitBatchPlan,
  CompilerBackend,
  HostCreateRequest,
  HostSetPropRequest,
  HostTemplateBlueprint,
} from "@levia/compiler";
import type { HostTemplateNode } from "levia-js";

const VOID_HTML_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

const NON_STATIC_DOM_PROPS = new Set([
  "style", "value", "checked", "disabled", "kind",
  "transform", "opacity", "translate", "scale", "rotate", "willChange",
]);

const DIRECT_STYLE_PROPS = new Set([
  "transform", "opacity", "translate", "scale", "rotate", "willChange",
]);

const DELEGATED_EVENTS = new Set([
  "click",
  "dblclick",
  "mousedown",
  "mouseup",
  "pointerdown",
  "pointerup",
  "keydown",
  "keyup",
  "input",
  "change",
]);

function escapeHtmlAttr(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlText(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

interface SlotPath {
  slot: number;
  path: number[];
}

function serializeBlueprintToHtml(
  node: HostTemplateNode,
  path: number[],
  slotPaths: SlotPath[],
  textSeededSlots: ReadonlySet<number>,
): string {
  if (node.slot !== undefined) {
    slotPaths.push({ slot: node.slot, path });
  }
  if (node.tag === "#text") {
    const textProp = node.props?.find((p) => p[0] === "textContent");
    if (textProp && typeof textProp[1] === "string") {
      return escapeHtmlText(textProp[1]);
    }
    return " ";
  }

  let attrsHtml = "";
  let staticText: string | null = null;
  const children = node.children ?? [];
  if (node.props) {
    for (let i = 0; i < node.props.length; i++) {
      const [k, v] = node.props[i];
      if (k === "textContent" && children.length === 0 && typeof v === "string") {
        staticText = v;
        continue;
      }
      const attrName = k === "className" ? "class" : k;
      if (v === true) {
        attrsHtml += ` ${attrName}`;
      } else if (v !== false) {
        attrsHtml += ` ${attrName}="${escapeHtmlAttr(v)}"`;
      }
    }
  }

  if (VOID_HTML_TAGS.has(node.tag)) {
    return `<${node.tag}${attrsHtml}>`;
  }
  if (staticText !== null) {
    return `<${node.tag}${attrsHtml}>${escapeHtmlText(staticText)}</${node.tag}>`;
  }
  if (children.length === 0 && node.slot !== undefined && textSeededSlots.has(node.slot)) {
    // Pre-seed a placeholder Text node cloned in C++ by cloneNode(true) so mount/update
    // can mutate `.firstChild.data` in-place with zero Text node allocation from JS.
    return `<${node.tag}${attrsHtml}> </${node.tag}>`;
  }
  let innerHtml = "";
  let domChildIdx = 0;
  for (let i = 0; i < children.length; i++) {
    if (i > 0 && children[i - 1].tag === "#text" && children[i].tag === "#text") {
      // Prevent HTML parser from merging adjacent #text nodes into a single Text node
      innerHtml += "<!>";
      domChildIdx++;
    }
    innerHtml += serializeBlueprintToHtml(
      children[i],
      [...path, domChildIdx],
      slotPaths,
      textSeededSlots,
    );
    domChildIdx++;
  }
  return `<${node.tag}${attrsHtml}>${innerHtml}</${node.tag}>`;
}

function isEventProp(propName: string, isEvent?: boolean): boolean {
  if (isEvent) return true;
  return (
    propName.length > 2 &&
    propName.charCodeAt(0) === 111 &&
    propName.charCodeAt(1) === 110 &&
    propName.charCodeAt(2) >= 65 &&
    propName.charCodeAt(2) <= 90
  );
}

export interface DomBackendOptions {
  /**
   * Extract compiled static templates into the entry HTML document during production builds:
   * - Static root shells are pre-rendered directly into the mount container (`#main` / `#app` / `#root`)
   *   for instant first-paint and zero-hydration in-place activation.
   * - Reusable templates (e.g. `<List>` rows) are emitted as `<template id="...">` tags in `index.html`.
   *
   * Defaults to `true` during production builds (`onBuildStart({ mode: "build" })`), `false` otherwise.
   */
  htmlTemplates?: boolean;
  /**
   * Optional mount container element id in `index.html` where pre-rendered root shells are injected.
   * When omitted, matches the first empty `<div id="main|app|root"></div>`.
   */
  mountId?: string;
}

function addAttrToRootHtml(html: string, attrName: string, attrValue: string): string {
  return html.replace(/^<([a-zA-Z][^\s/>]*)/, `<$1 ${attrName}="${escapeHtmlAttr(attrValue)}"`);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Create the zero-overhead DOM compiler backend for `@levia/compiler`.
 *
 * Emits direct DOM operations (compile-time `<template>` HTML, static `firstChild`/`nextSibling`
 * slot traversal, direct `textContent`/`className`/`$$click` writes, `DocumentFragment` batching)
 * with zero runtime `HostAdapter` dispatch and zero `new Function` (100% CSP-safe).
 */
export function dom(options: DomBackendOptions = {}): CompilerBackend {
  const blueprintSlotPaths = new WeakMap<HostTemplateNode, SlotPath[]>();
  const blueprintTextSlots = new WeakMap<HostTemplateNode, Set<number>>();
  let activeTextSeededExprs = new Set<string>();
  let inLoopBatch = false;
  let hoistedEventSeq = 0;

  let extractToHtml = options.htmlTemplates === true;
  let rootShellSeq = 0;
  let docTemplateSeq = 0;
  let rootShells: Array<{ id: string; fallbackId: string; html: string }> = [];
  let docTemplates: Array<{ id: string; html: string }> = [];

  function tryHoistLoopEventHandler(
    ctx: BackendEmitContext,
    valueExpr: string,
  ): string | null {
    if (!inLoopBatch) return null;
    const trimmed = valueExpr.trim();
    const m = /^\(\s*(\w+)?\s*\)\s*=>\s*([\s\S]+)$/.exec(trimmed);
    if (!m) return null;
    const evParam = m[1];
    const bodyRaw = m[2].trim();
    // Only hoist closures that identify their row solely via (__id, __myGen)
    if (!/\b__id\b/.test(bodyRaw)) return null;
    if (/\b(__r|__pRow|__h|__myGen_\w+)\b/.test(bodyRaw)) return null;

    const fnName = `__levia_ev_${hoistedEventSeq++}`;
    const params = evParam ? `__id, __myGen, ${evParam}` : `__id, __myGen`;
    const body = bodyRaw.startsWith("{") ? bodyRaw : `{ return ${bodyRaw}; }`;
    ctx.addModuleInit(`function ${fnName}(${params}) ${body}`);
    return fnName;
  }

  function emitInsert(
    ctx: BackendEmitContext,
    hostExpr: string,
    parentExpr: string | undefined,
    beforeExpr: string | undefined,
    indent: string,
    batchVar?: string,
  ): string[] {
    let resolvedParent = parentExpr;
    if (resolvedParent === undefined) {
      ctx.addImport("@levia/dom", "getDomRoot as _$root");
      resolvedParent = "_$root()";
    }
    if (beforeExpr !== undefined) {
      const out: string[] = [];
      if (batchVar) {
        out.push(
          `${indent}if (${batchVar} !== null) { ${batchVar}_p.appendChild(${batchVar}); ${batchVar} = null; ${batchVar}_p = null; } else if (${batchVar}_dp !== null) { ${batchVar}_dp.insertBefore(${batchVar}_p, ${batchVar}_dn); ${batchVar}_dp = null; ${batchVar}_dn = null; ${batchVar}_p = null; }`,
        );
      }
      out.push(`${indent}(${resolvedParent}).insertBefore(${hostExpr}, ${beforeExpr});`);
      return out;
    }
    if (batchVar) {
      return [
        `${indent}${batchVar}_fp = ${resolvedParent};`,
        `${indent}if (${batchVar}_p !== ${batchVar}_fp) {`,
        `${indent}  if (${batchVar} !== null) { ${batchVar}_p.appendChild(${batchVar}); ${batchVar} = null; }`,
        `${indent}  else if (${batchVar}_dp !== null) { ${batchVar}_dp.insertBefore(${batchVar}_p, ${batchVar}_dn); ${batchVar}_dp = null; ${batchVar}_dn = null; }`,
        `${indent}  ${batchVar}_p = ${batchVar}_fp;`,
        `${indent}  if (${batchVar}_p.firstChild === null && ${batchVar}_p.parentNode !== null) { ${batchVar}_dp = ${batchVar}_p.parentNode; ${batchVar}_dn = ${batchVar}_p.nextSibling; ${batchVar}_p.remove(); }`,
        `${indent}  else { ${batchVar} = document.createDocumentFragment(); }`,
        `${indent}}`,
        `${indent}(${batchVar} !== null ? ${batchVar} : ${batchVar}_p).appendChild(${hostExpr});`,
      ];
    }
    if (extractToHtml && parentExpr === undefined) {
      return [`${indent}if (!${hostExpr}.parentNode) (${resolvedParent}).appendChild(${hostExpr});`];
    }
    return [`${indent}(${resolvedParent}).appendChild(${hostExpr});`];
  }

  return {
    name: "dom",
    supportsTemplates: true,

    onBuildStart(context?: { mode?: "serve" | "build" }): void {
      extractToHtml =
        options.htmlTemplates !== undefined
          ? options.htmlTemplates
          : context?.mode === "build";
      rootShellSeq = 0;
      docTemplateSeq = 0;
      rootShells = [];
      docTemplates = [];
      hoistedEventSeq = 0;
    },

    transformDocument(doc: string): string {
      if (!extractToHtml || (rootShells.length === 0 && docTemplates.length === 0)) {
        return doc;
      }

      let out = doc;
      const templatesToEmit: Array<{ id: string; html: string }> = [];

      if (rootShells.length > 0) {
        const idPattern = options.mountId
          ? escapeRegExp(options.mountId)
          : "(?:main|app|root)";
        const mountRe = new RegExp(
          `(<div\\b[^>]*\\bid=["']${idPattern}["'][^>]*>)\\s*(<\\/div>)`,
        );
        if (mountRe.test(out)) {
          const combinedRootHtml = rootShells
            .map((r) => addAttrToRootHtml(r.html, "data-c-r", r.id))
            .join("");
          out = out.replace(mountRe, (_m, open: string, close: string) => `${open}${combinedRootHtml}${close}`);
        } else {
          // Graceful fallback: mount container not found in index.html, emit as <template> tags
          for (const r of rootShells) {
            templatesToEmit.push({ id: r.fallbackId, html: r.html });
          }
        }
      }

      for (const t of docTemplates) {
        templatesToEmit.push(t);
      }

      if (templatesToEmit.length > 0) {
        const templatesHtml = templatesToEmit
          .map((t) => `<template id="${t.id}">${t.html}</template>`)
          .join("");
        if (/<\/body>/i.test(out)) {
          out = out.replace(/<\/body>/i, (closing) => `${templatesHtml}${closing}`);
        } else {
          out += templatesHtml;
        }
      }

      return out;
    },

    canBakeTemplateProp(_tag: string, propName: string): boolean {
      return !NON_STATIC_DOM_PROPS.has(propName);
    },

    emitTemplateDecl(ctx: BackendEmitContext, tmpl: HostTemplateBlueprint): string[] {
      const textSlots = new Set<number>();
      if (tmpl.slotPropNames) {
        for (let i = 0; i < tmpl.slotPropNames.length; i++) {
          const props = tmpl.slotPropNames[i];
          if (props && (props.includes("textContent") || props.includes("text"))) {
            textSlots.add(i);
          }
        }
      }
      const slotPaths: SlotPath[] = [];
      const html = serializeBlueprintToHtml(tmpl.blueprint, [], slotPaths, textSlots);
      blueprintSlotPaths.set(tmpl.blueprint, slotPaths);
      blueprintTextSlots.set(tmpl.blueprint, textSlots);

      if (extractToHtml) {
        if (tmpl.isRoot) {
          const rootId = String(rootShellSeq++);
          const fallbackId = `__c_r${rootId}`;
          rootShells.push({ id: rootId, fallbackId, html });
          ctx.addImport("@levia/dom", "hydrateRoot as _$hydrateRoot");
          return [
            `const ${tmpl.varName} = _$hydrateRoot(${JSON.stringify(rootId)}, ${JSON.stringify(fallbackId)});`,
          ];
        }
        const tplId = `__c_t${docTemplateSeq++}`;
        docTemplates.push({ id: tplId, html });
        ctx.addImport("@levia/dom", "templateFromId as _$templateFromId");
        return [`const ${tmpl.varName} = _$templateFromId(${JSON.stringify(tplId)});`];
      }

      ctx.addImport("@levia/dom", "template as _$template");
      return [`const ${tmpl.varName} = _$template(${JSON.stringify(html)});`];
    },

    emitInstantiateTemplate(
      _ctx: BackendEmitContext,
      tmpl: HostTemplateBlueprint,
      targetVar: string,
      indent: string,
    ): { lines: string[]; slotExprs: string[] } {
      const lines: string[] = [`${indent}const ${targetVar} = ${tmpl.varName}();`];
      const slotExprs = new Array<string>(tmpl.slotCount);
      const slotPaths = blueprintSlotPaths.get(tmpl.blueprint) ?? [];
      const textSlots = blueprintTextSlots.get(tmpl.blueprint);
      activeTextSeededExprs = new Set<string>();

      const pathVar = new Map<string, string>();
      pathVar.set("", targetVar);
      let seq = 0;

      const resolvePath = (path: number[]): string => {
        const key = path.join(",");
        const existing = pathVar.get(key);
        if (existing) return existing;
        const parentPath = path.slice(0, -1);
        const childIdx = path[path.length - 1];
        const parentVar = resolvePath(parentPath);
        let expr: string;
        if (childIdx === 0) {
          expr = `${parentVar}.firstChild`;
        } else {
          const prevKey = [...parentPath, childIdx - 1].join(",");
          const prevVar = pathVar.get(prevKey);
          expr = prevVar
            ? `${prevVar}.nextSibling`
            : `${parentVar}.firstChild` + ".nextSibling".repeat(childIdx);
        }
        const v = `__n${seq++}`;
        lines.push(`${indent}const ${v} = ${expr};`);
        pathVar.set(key, v);
        return v;
      };

      for (let i = 0; i < slotPaths.length; i++) {
        const { slot, path } = slotPaths[i];
        const expr = resolvePath(path);
        slotExprs[slot] = expr;
        if (textSlots?.has(slot)) {
          activeTextSeededExprs.add(expr);
        }
      }

      return { lines, slotExprs };
    },

    emitInsertHost(ctx, hostExpr, parentExpr, beforeExpr, indent, batchVar): string[] {
      return emitInsert(ctx, hostExpr, parentExpr, beforeExpr, indent, batchVar);
    },

    emitCreateHost(ctx: BackendEmitContext, req: HostCreateRequest): string[] {
      activeTextSeededExprs.clear();
      const out: string[] = [];
      if (req.tag === "#text") {
        out.push(`${req.indent}const ${req.targetVar} = document.createTextNode("");`);
      } else {
        const resolvedTag = !req.tag || req.tag === "host" ? "div" : req.tag;
        out.push(
          `${req.indent}const ${req.targetVar} = document.createElement(${JSON.stringify(resolvedTag)});`,
        );
      }
      out.push(
        ...emitInsert(
          ctx,
          req.targetVar,
          req.parentExpr,
          req.beforeExpr,
          req.indent,
          req.batchVar,
        ),
      );
      return out;
    },

    emitSetProp(ctx: BackendEmitContext, req: HostSetPropRequest): string {
      const { hostExpr, tag, propName, valueExpr, phase } = req;

      if (tag === "#text") {
        if (propName === "textContent" || propName === "text") {
          return `${hostExpr}.nodeValue = ${valueExpr};`;
        }
        return "";
      }

      if (propName === "textContent" || propName === "text") {
        if (phase === "mount" && activeTextSeededExprs.has(hostExpr)) {
          return `${hostExpr}.firstChild.data = ${valueExpr};`;
        }
        if (phase === "update") {
          return `if (${hostExpr}.firstChild) ${hostExpr}.firstChild.data = ${valueExpr}; else ${hostExpr}.textContent = ${valueExpr};`;
        }
        return `${hostExpr}.textContent = ${valueExpr};`;
      }

      if (propName === "className" || propName === "class") {
        if (phase === "mount") {
          return `if (${valueExpr}) ${hostExpr}.className = ${valueExpr};`;
        }
        return `${hostExpr}.className = ${valueExpr};`;
      }

      if (DIRECT_STYLE_PROPS.has(propName)) {
        return `${hostExpr}.style.${propName} = ${valueExpr};`;
      }

      if (isEventProp(propName, req.isEvent)) {
        const eventType = propName.slice(2).toLowerCase();
        if (DELEGATED_EVENTS.has(eventType)) {
          ctx.addImport("@levia/dom", "delegateEvents as _$delegateEvents");
          ctx.addModuleInit(`_$delegateEvents([${JSON.stringify(eventType)}]);`);
          const hoisted = tryHoistLoopEventHandler(ctx, valueExpr);
          if (hoisted) {
            return `${hostExpr}.$$${eventType} = ${hoisted}; ${hostExpr}.$$${eventType}Id = __id; ${hostExpr}.$$${eventType}Gen = __myGen;`;
          }
          return `${hostExpr}.$$${eventType} = ${valueExpr};`;
        }
      }

      ctx.addImport("@levia/dom", "setProp as _$setProp");
      return `_$setProp(${hostExpr}, ${JSON.stringify(propName)}, ${valueExpr});`;
    },

    emitRemoveHost(_ctx: BackendEmitContext, hostExpr: string): string {
      return `${hostExpr}.remove();`;
    },

    emitSwapHosts(ctx: BackendEmitContext, hostAExpr: string, hostBExpr: string): string {
      ctx.addImport("@levia/dom", "swapNodes as _$swapNodes");
      return `_$swapNodes(${hostAExpr}, ${hostBExpr});`;
    },

    emitClearChildren(_ctx: BackendEmitContext, parentExpr: string): string {
      return `${parentExpr}.textContent = "";`;
    },

    planCommitBatch(
      _ctx: BackendEmitContext,
      info: CommitBatchContext,
    ): CommitBatchPlan | null {
      if (!info.isLoop) {
        inLoopBatch = false;
        return null;
      }
      inLoopBatch = true;
      const b = "__frag";
      return {
        batchVar: b,
        beforeLoop: [`  let ${b} = null, ${b}_p = null, ${b}_fp, ${b}_dp = null, ${b}_dn = null;`],
        afterLoop: [
          `  if (${b} !== null) ${b}_p.appendChild(${b});`,
          `  else if (${b}_dp !== null) ${b}_dp.insertBefore(${b}_p, ${b}_dn);`,
        ],
        flushStmt: `if (${b} !== null) { ${b}_p.appendChild(${b}); ${b} = null; ${b}_p = null; } else if (${b}_dp !== null) { ${b}_dp.insertBefore(${b}_p, ${b}_dn); ${b}_dp = null; ${b}_dn = null; ${b}_p = null; }`,
      };
    },
  };
}

export const domBackend: CompilerBackend = dom();
export default dom;
