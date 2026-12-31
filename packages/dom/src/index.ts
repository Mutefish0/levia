import {
  flush,
  runWithMountScope,
  setHmrPreservingHosts,
  setHostAdapter,
  type HostAdapter,
  type HostMountInfo,
  type HostTemplateNode,
} from "levia-js";

export type DisposeFn = () => void;

export interface DomDocumentLike {
  createElement(tagName: string): HTMLElement;
  createTextNode?(text: string): Text;
  createDocumentFragment(): DocumentFragment;
}

export interface RenderOptions {
  /** 默认创建的宿主标签名，默认 "div" */
  tagName?: string;
  /** 默认附加到每个宿主节点的 className */
  defaultClassName?: string;
  /** 严格 GPU-only 模式：仅允许合成层属性、className 与事件 */
  gpuOnly?: boolean;
  /** 可选自定义 document（用于无浏览器环境的测试或自定义宿主） */
  doc?: DomDocumentLike;
}

export interface GpuDomHostOptions {
  defaultClassName?: string;
  doc?: DomDocumentLike;
}

const GPU_STYLE_KEYS = new Set([
  "transform",
  "opacity",
  "translate",
  "scale",
  "rotate",
  "willChange",
]);

const VOID_HTML_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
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

function serializeBlueprintToHtml(
  node: HostTemplateNode,
  path: number[],
  slotPaths: Array<{ slot: number; path: number[] }>,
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
  let innerHtml = "";
  let domChildIdx = 0;
  for (let i = 0; i < children.length; i++) {
    if (i > 0 && children[i - 1].tag === "#text" && children[i].tag === "#text") {
      innerHtml += "<!>";
      domChildIdx++;
    }
    innerHtml += serializeBlueprintToHtml(children[i], [...path, domChildIdx], slotPaths);
    domChildIdx++;
  }
  return `<${node.tag}${attrsHtml}>${innerHtml}</${node.tag}>`;
}

function buildSlotExtractor(
  slotPaths: ReadonlyArray<{ slot: number; path: number[] }>,
): ((root: HTMLElement, slots: HTMLElement[]) => void) | null {
  if (slotPaths.length === 0) return null;
  const pathVar = new Map<string, string>();
  pathVar.set("", "r");
  let seq = 0;
  const stmts: string[] = [];

  const resolve = (path: number[]): string => {
    const key = path.join(",");
    const existing = pathVar.get(key);
    if (existing) return existing;
    const parentPath = path.slice(0, -1);
    const childIdx = path[path.length - 1];
    const parentVar = resolve(parentPath);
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
    const v = `n${seq++}`;
    stmts.push(`const ${v}=${expr};`);
    pathVar.set(key, v);
    return v;
  };

  for (let i = 0; i < slotPaths.length; i++) {
    const { slot, path } = slotPaths[i];
    const v = resolve(path);
    stmts.push(`s[${slot}]=${v};`);
  }

  return new Function("r", "s", stmts.join("")) as (
    root: HTMLElement,
    slots: HTMLElement[],
  ) => void;
}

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

function isEventKey(key: string): boolean {
  return key.length > 2 && key.charCodeAt(0) === 111 && key.charCodeAt(1) === 110;
}

export function prepareGpuContainer(container: HTMLElement): void {
  container.style.position = "relative";
  container.style.overflow = "hidden";
  container.style.contain = "layout style size";
}

const elementListeners = new WeakMap<
  HTMLElement,
  Map<string, EventListenerOrEventListenerObject>
>();

// ============================================================================
// Direct DOM Runtime Helpers (used by `@levia/dom/compiler` zero-overhead codegen)
// ============================================================================

let activeDomRoot: Element | DocumentFragment | null = null;
let activeDomContainer: Element | null = null;

export function getDomRoot(): Element | DocumentFragment {
  if (!activeDomRoot) {
    throw new Error("[Levia DOM] No active DOM root. Mount components via render() from @levia/dom.");
  }
  return activeDomRoot;
}

export function setDomRoot(
  root: Element | DocumentFragment | null,
): Element | DocumentFragment | null {
  const prev = activeDomRoot;
  activeDomRoot = root;
  return prev;
}

export function setDomContainer(container: Element | null): Element | null {
  const prev = activeDomContainer;
  activeDomContainer = container;
  return prev;
}

export function template(html: string): () => HTMLElement {
  let tmpl: HTMLTemplateElement | null = null;
  return () => {
    if (tmpl === null) {
      tmpl = document.createElement("template");
      tmpl.innerHTML = html;
    }
    return tmpl.content.firstChild!.cloneNode(true) as HTMLElement;
  };
}

export function templateFromId(id: string): () => HTMLElement {
  let node: Node | null = null;
  return () => {
    if (node === null) {
      const el = document.getElementById(id) as HTMLTemplateElement | null;
      if (!el || !el.content || !el.content.firstChild) {
        throw new Error(`[Levia DOM] Missing pre-rendered <template id="${id}"> in document.`);
      }
      node = el.content.firstChild;
    }
    return node.cloneNode(true) as HTMLElement;
  };
}

export function hydrateRoot(rootId: string, fallbackTplId?: string): () => HTMLElement {
  let fallback: (() => HTMLElement) | null = null;
  return () => {
    const container = activeDomContainer;
    if (container) {
      let el = container.firstElementChild;
      while (el) {
        if (el.getAttribute("data-c-r") === rootId) {
          el.removeAttribute("data-c-r");
          return el as HTMLElement;
        }
        el = el.nextElementSibling;
      }
    }
    if (fallback === null && fallbackTplId) {
      fallback = templateFromId(fallbackTplId);
    }
    if (fallback) {
      return fallback();
    }
    throw new Error(`[Levia DOM] Missing pre-rendered root shell [data-c-r="${rootId}"] in container.`);
  };
}

const globalDelegatedEvents = new Set<string>();

function globalDelegatedDispatch(e: Event): void {
  const propKey = `$$${e.type}`;
  let node = e.target as (Node & Record<string, unknown>) | null;
  while (node) {
    const handler = node[propKey];
    if (typeof handler === "function") {
      const id = node[`${propKey}Id`];
      if (id !== undefined) {
        (handler as (id: number, gen: number, ev: Event) => void)(
          id as number,
          node[`${propKey}Gen`] as number,
          e,
        );
      } else {
        (handler as EventListener)(e);
      }
      if (e.cancelBubble) return;
    }
    node = node.parentNode as (Node & Record<string, unknown>) | null;
  }
}

export function delegateEvents(eventNames: readonly string[]): void {
  if (typeof document === "undefined") return;
  for (let i = 0; i < eventNames.length; i++) {
    const name = eventNames[i];
    if (!globalDelegatedEvents.has(name)) {
      globalDelegatedEvents.add(name);
      document.addEventListener(name, globalDelegatedDispatch);
    }
  }
}

export function swapNodes(a: Node, b: Node): void {
  if (a === b) return;
  const parentA = a.parentNode;
  const parentB = b.parentNode;
  if (!parentA || !parentB) return;
  const nextA = a.nextSibling;
  const nextB = b.nextSibling;
  if (nextA === b) {
    parentA.insertBefore(b, a);
  } else if (nextB === a) {
    parentB.insertBefore(a, b);
  } else {
    parentA.insertBefore(b, nextA);
    parentB.insertBefore(a, nextB);
  }
}

export function setProp(el: HTMLElement, key: string, value: unknown): void {
  if (el.nodeType === 3) {
    if (key === "textContent" || key === "text") {
      el.nodeValue = value == null ? "" : String(value);
    }
    return;
  }
  if (isEventKey(key)) {
    const eventType = key.slice(2).toLowerCase();
    let perEl = elementListeners.get(el);
    if (!perEl) {
      perEl = new Map();
      elementListeners.set(el, perEl);
    }
    const prev = perEl.get(eventType);
    if (prev) {
      el.removeEventListener(eventType, prev);
      perEl.delete(eventType);
    }
    if (typeof value === "function") {
      const fn = value as EventListener;
      el.addEventListener(eventType, fn);
      perEl.set(eventType, fn);
    }
    return;
  }
  if (key === "style") {
    if (typeof value === "string") {
      el.style.cssText = value;
    } else if (value && typeof value === "object") {
      const styleObj = el.style as unknown as Record<string, string>;
      const src = value as Record<string, unknown>;
      for (const k in src) {
        const v = src[k];
        styleObj[k] = v == null ? "" : String(v);
      }
    }
    return;
  }
  if (key === "value" || key === "checked" || key === "disabled") {
    (el as unknown as Record<string, unknown>)[key] = value;
  }
  if (value == null || value === false) {
    el.removeAttribute(key);
  } else {
    el.setAttribute(key, value === true ? "" : String(value));
  }
}

export function createDomAdapter(
  target: Element | DocumentFragment,
  options: RenderOptions = {},
  mountedNodes?: Set<HTMLElement>,
  delegatedRoot?: Element,
  delegatedListeners?: Map<string, EventListener>,
): HostAdapter<HTMLElement> {
  const tagName = options.tagName ?? "div";
  const defaultClass = options.defaultClassName ?? "";
  const gpuOnly = options.gpuOnly ?? false;
  const doc: DomDocumentLike = options.doc ?? document;
  const canDelegate = Boolean(
    delegatedRoot &&
      delegatedListeners &&
      typeof Node !== "undefined" &&
      delegatedRoot instanceof Node,
  );

  // Per-commit DocumentFragment auto-batching (100% encapsulated in @levia/dom)
  let inCommit = false;
  let batchParent: Element | DocumentFragment | null = null;
  let batchFrag: DocumentFragment | null = null;
  let batchSingle: HTMLElement | null = null;

  function flushInsertBatch(): void {
    if (batchParent === null) return;
    if (batchFrag !== null) {
      batchParent.appendChild(batchFrag);
      batchFrag = null;
    } else if (batchSingle !== null) {
      batchParent.appendChild(batchSingle);
      batchSingle = null;
    }
    batchParent = null;
  }

  function delegatedDispatch(e: Event): void {
    const propKey = `$$${e.type}`;
    let node = e.target as (Node & Record<string, unknown>) | null;
    while (node && node !== (delegatedRoot as unknown as Node)) {
      const handler = node[propKey];
      if (typeof handler === "function") {
        (handler as EventListener)(e);
        if (e.cancelBubble) return;
      }
      node = node.parentNode as (Node & Record<string, unknown>) | null;
    }
  }

  function setEvent(el: HTMLElement, key: string, value: unknown): void {
    const eventType = key.slice(2).toLowerCase();
    if (canDelegate && DELEGATED_EVENTS.has(eventType)) {
      const propKey = `$$${eventType}`;
      (el as unknown as Record<string, unknown>)[propKey] =
        typeof value === "function" ? value : undefined;
      if (typeof value === "function" && !delegatedListeners!.has(eventType)) {
        delegatedListeners!.set(eventType, delegatedDispatch);
        delegatedRoot!.addEventListener(eventType, delegatedDispatch);
      }
      return;
    }
    let perEl = elementListeners.get(el);
    if (!perEl) {
      perEl = new Map();
      elementListeners.set(el, perEl);
    }
    const prev = perEl.get(eventType);
    if (prev) {
      el.removeEventListener(eventType, prev);
      perEl.delete(eventType);
    }
    if (typeof value === "function") {
      const fn = value as EventListener;
      el.addEventListener(eventType, fn);
      perEl.set(eventType, fn);
    }
  }

  function clearEvents(el: HTMLElement): void {
    const perEl = elementListeners.get(el);
    if (!perEl) return;
    for (const [eventType, fn] of perEl) {
      el.removeEventListener(eventType, fn);
    }
    perEl.clear();
  }

  return {
    createHost(tag?: string, info?: HostMountInfo<HTMLElement>): HTMLElement {
      if (tag === "#text") {
        const textNode = (
          doc.createTextNode ? doc.createTextNode("") : doc.createElement("span")
        ) as unknown as HTMLElement;
        const parent = info?.parent ?? target;
        if (info?.before) {
          parent.insertBefore(textNode, info.before);
        } else {
          parent.appendChild(textNode);
        }
        mountedNodes?.add(textNode);
        return textNode;
      }
      const resolvedTag = !tag || tag === "host" ? tagName : tag;
      const el = doc.createElement(resolvedTag);
      if (defaultClass) {
        el.className = defaultClass;
      }
      if (gpuOnly) {
        const style = el.style;
        style.position = "absolute";
        style.left = "0";
        style.top = "0";
        style.willChange = "transform";
        style.contain = "layout style paint";
      }
      const parent = info?.parent ?? target;
      if (info?.before) {
        parent.insertBefore(el, info.before);
      } else {
        parent.appendChild(el);
      }
      mountedNodes?.add(el);
      return el;
    },

    setHostProp(el: HTMLElement, key: string, value: unknown): void {
      if (el.nodeType === 3) {
        if (key === "textContent" || key === "text") {
          el.nodeValue = value == null ? "" : String(value);
        }
        return;
      }
      switch (key) {
        case "transform":
          el.style.transform = value == null ? "" : String(value);
          return;
        case "opacity":
          el.style.opacity = value == null ? "" : String(value);
          return;
        case "translate":
          el.style.translate = value == null ? "" : String(value);
          return;
        case "scale":
          el.style.scale = value == null ? "" : String(value);
          return;
        case "rotate":
          el.style.rotate = value == null ? "" : String(value);
          return;
        case "willChange":
          el.style.willChange = value == null ? "" : String(value);
          return;
        case "className":
        case "class":
          if (value) {
            el.className = String(value);
          } else if (el.className) {
            el.className = "";
          }
          return;
        case "kind":
          if (gpuOnly && value === "swarm") {
            el.style.display = "none";
          } else if (el.dataset) {
            el.dataset.kind = value == null ? "" : String(value);
          }
          return;
      }

      if (isEventKey(key)) {
        setEvent(el, key, value);
        return;
      }

      if (gpuOnly) {
        throw new Error(`[Levia DOM Host] Non-GPU property blocked: "${key}"`);
      }

      if (key === "textContent" || key === "text") {
        el.textContent = value == null ? "" : String(value);
        return;
      }

      if (key === "style") {
        if (typeof value === "string") {
          el.style.cssText = value;
        } else if (value && typeof value === "object") {
          const styleObj = el.style as unknown as Record<string, string>;
          const src = value as Record<string, unknown>;
          for (const k in src) {
            const v = src[k];
            styleObj[k] = v == null ? "" : String(v);
          }
        }
        return;
      }

      if (key === "value" || key === "checked" || key === "disabled") {
        (el as unknown as Record<string, unknown>)[key] = value;
      }

      if (value == null || value === false) {
        el.removeAttribute(key);
      } else {
        el.setAttribute(key, value === true ? "" : String(value));
      }
    },

    removeHost(el: HTMLElement): void {
      flushInsertBatch();
      clearEvents(el);
      mountedNodes?.delete(el);
      el.remove();
    },

    swapHosts(a: HTMLElement, b: HTMLElement): void {
      flushInsertBatch();
      if (a === b) return;
      const parentA = a.parentNode;
      const parentB = b.parentNode;
      if (!parentA || !parentB) return;
      const nextA = a.nextSibling;
      const nextB = b.nextSibling;
      if (nextA === b) {
        parentA.insertBefore(b, a);
      } else if (nextB === a) {
        parentB.insertBefore(a, b);
      } else {
        parentA.insertBefore(b, nextA);
        parentB.insertBefore(a, nextB);
      }
    },

    createTemplate(blueprint: HostTemplateNode): (slots?: HTMLElement[]) => HTMLElement {
      let tmpl: HTMLTemplateElement | null = null;
      let extract: ((root: HTMLElement, slots: HTMLElement[]) => void) | null = null;
      return (slots?: HTMLElement[]) => {
        if (tmpl === null) {
          const slotPaths: Array<{ slot: number; path: number[] }> = [];
          const html = serializeBlueprintToHtml(blueprint, [], slotPaths);
          tmpl = doc.createElement("template") as HTMLTemplateElement;
          tmpl.innerHTML = html;
          extract = buildSlotExtractor(slotPaths);
        }
        const root = tmpl.content.firstChild!.cloneNode(true) as HTMLElement;
        if (slots && extract) extract(root, slots);
        return root;
      };
    },

    insertHost(
      el: HTMLElement,
      parent?: HTMLElement | null,
      before?: HTMLElement | null,
    ): void {
      const p = parent ?? target;
      if (p === target) {
        mountedNodes?.add(el);
      }
      if (before) {
        flushInsertBatch();
        p.insertBefore(el, before);
        return;
      }
      if (inCommit) {
        if (batchParent === p) {
          if (batchFrag === null) {
            batchFrag = doc.createDocumentFragment();
            if (batchSingle !== null) {
              batchFrag.appendChild(batchSingle);
              batchSingle = null;
            }
          }
          batchFrag.appendChild(el);
        } else {
          flushInsertBatch();
          batchParent = p;
          batchSingle = el;
        }
        return;
      }
      p.appendChild(el);
    },

    clearChildren(parent: HTMLElement): void {
      flushInsertBatch();
      parent.textContent = "";
    },

    beginCommit(): void {
      inCommit = true;
    },

    endCommit(): void {
      flushInsertBatch();
      inCommit = false;
    },
  };
}

/**
 * Zero-overhead DOM mount API for apps compiled with `@levia/dom/compiler` (`dom()`).
 *
 * ```tsx
 * const dispose = render(() => App(), document.getElementById("app")!);
 * // Later unmount: removes all DOM hosts, runs useResource dispose in LIFO order, releases storage
 * dispose();
 * ```
 */
export function render(
  code: () => unknown,
  container: Element,
  options: RenderOptions = {},
): DisposeFn {
  const doc: DomDocumentLike = options.doc ?? document;

  if (options.gpuOnly && "style" in container) {
    prepareGpuContainer(container as HTMLElement);
  }

  const prevRoot = setDomRoot(container);
  const prevContainer = setDomContainer(container);
  let unmounts: Array<() => void> = [];
  let disposed = false;

  function unmountCurrent(): void {
    const currentRootBeforeDispose = setDomRoot(container);
    const currentContainerBeforeDispose = setDomContainer(container);
    try {
      for (let i = 0; i < unmounts.length; i++) {
        unmounts[i]();
      }
      flush();
    } finally {
      setDomRoot(
        currentRootBeforeDispose === container ? prevRoot : currentRootBeforeDispose,
      );
      setDomContainer(
        currentContainerBeforeDispose === container
          ? prevContainer
          : currentContainerBeforeDispose,
      );
    }
    unmounts = [];
  }

  function mountCode(fn: () => unknown, directInContainer = false): void {
    const mountTarget = directInContainer
      ? container
      : doc.createDocumentFragment();
    setDomRoot(mountTarget);
    setDomContainer(container);
    try {
      const scope = runWithMountScope(fn, remount);
      unmounts = scope.unmounts;
      if (!directInContainer && mountTarget.firstChild !== null) {
        container.appendChild(mountTarget);
      }
      setDomRoot(container);
      flush();
    } catch (err) {
      setDomRoot(prevRoot);
      setDomContainer(prevContainer);
      throw err;
    }
  }

  function remount(nextCode: () => unknown, beforeMount?: () => void): void {
    if (disposed) return;
    const activeEl =
      typeof document !== "undefined" ? (document.activeElement as any) : null;
    const hadFocus =
      activeEl !== null &&
      typeof container.contains === "function" &&
      container.contains(activeEl);
    const selStart =
      hadFocus && typeof activeEl.selectionStart === "number"
        ? activeEl.selectionStart
        : null;
    const selEnd =
      hadFocus && typeof activeEl.selectionEnd === "number"
        ? activeEl.selectionEnd
        : null;

    setHmrPreservingHosts(true);
    try {
      unmountCurrent();
      beforeMount?.();
    } finally {
      setHmrPreservingHosts(false);
    }

    mountCode(nextCode, true);

    if (hadFocus && activeEl.isConnected && document.activeElement !== activeEl) {
      if (typeof activeEl.focus === "function") activeEl.focus();
      if (
        selStart !== null &&
        selEnd !== null &&
        typeof activeEl.setSelectionRange === "function"
      ) {
        try {
          activeEl.setSelectionRange(selStart, selEnd);
        } catch {
          // Ignore inputs that don't support setSelectionRange (e.g. checkbox)
        }
      }
    }
  }

  mountCode(code);

  return function dispose(): void {
    if (disposed) return;
    disposed = true;
    unmountCurrent();
  };
}

/**
 * Runtime-adapter DOM mount API for apps compiled with the generic `HostAdapter` backend
 * (without `@levia/dom/compiler`).
 */
export function renderWithAdapter(
  code: () => unknown,
  container: Element,
  options: RenderOptions = {},
): DisposeFn {
  const doc: DomDocumentLike = options.doc ?? document;
  const mountedNodes = new Set<HTMLElement>();

  if (options.gpuOnly && "style" in container) {
    prepareGpuContainer(container as HTMLElement);
  }

  const fragment = doc.createDocumentFragment();
  const delegatedListeners = new Map<string, EventListener>();
  const fragmentAdapter = createDomAdapter(
    fragment,
    options,
    mountedNodes,
    container,
    delegatedListeners,
  );
  const liveAdapter = createDomAdapter(
    container,
    options,
    mountedNodes,
    container,
    delegatedListeners,
  );

  const prevAdapter = setHostAdapter(fragmentAdapter);
  const prevRoot = setDomRoot(fragment);
  const prevContainer = setDomContainer(container);
  let unmounts: Array<() => void> = [];

  try {
    const scope = runWithMountScope(code);
    unmounts = scope.unmounts;
    if (fragment.firstChild !== null) {
      container.appendChild(fragment);
    }
    setHostAdapter(liveAdapter);
    setDomRoot(container);
    flush();
  } catch (err) {
    for (const el of mountedNodes) {
      el.remove();
    }
    mountedNodes.clear();
    setHostAdapter(prevAdapter);
    setDomRoot(prevRoot);
    setDomContainer(prevContainer);
    throw err;
  }

  let disposed = false;
  return function dispose(): void {
    if (disposed) return;
    disposed = true;

    const currentBeforeDispose = setHostAdapter(liveAdapter);
    const currentRootBeforeDispose = setDomRoot(container);
    const currentContainerBeforeDispose = setDomContainer(container);
    try {
      for (let i = 0; i < unmounts.length; i++) {
        unmounts[i]();
      }
      flush();
      for (const el of mountedNodes) {
        liveAdapter.removeHost?.(el);
      }
      mountedNodes.clear();
      for (const [eventType, fn] of delegatedListeners) {
        container.removeEventListener(eventType, fn);
      }
      delegatedListeners.clear();
    } finally {
      setHostAdapter(currentBeforeDispose === liveAdapter ? prevAdapter : currentBeforeDispose);
      setDomRoot(currentRootBeforeDispose === container ? prevRoot : currentRootBeforeDispose);
      setDomContainer(
        currentContainerBeforeDispose === container ? prevContainer : currentContainerBeforeDispose,
      );
    }
  };
}
