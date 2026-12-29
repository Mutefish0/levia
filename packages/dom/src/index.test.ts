import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { compile } from "../../compiler/src/parse.ts";
import { renderWithAdapter as render, createDomAdapter, type RenderOptions } from "./index.ts";

// Lightweight in-memory DOM implementation for Node Vitest (no external jsdom needed)
class MockElement {
  readonly tagName: string;
  className = "";
  textContent = "";
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Set<(e?: unknown) => void>>();
  readonly children: MockElement[] = [];
  parentNode: MockElement | null = null;

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get nextSibling(): MockElement | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    if (idx === -1 || idx + 1 >= this.parentNode.children.length) return null;
    return this.parentNode.children[idx + 1];
  }

  appendChild(child: MockElement): MockElement {
    if (child.tagName === "#FRAGMENT") {
      for (const grand of [...child.children]) {
        this.appendChild(grand);
      }
      return child;
    }
    if (child.parentNode) child.remove();
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child: MockElement, ref: MockElement | null): MockElement {
    if (child.parentNode) child.remove();
    if (ref === null) return this.appendChild(child);
    const idx = this.children.indexOf(ref);
    if (idx === -1) return this.appendChild(child);
    child.parentNode = this;
    this.children.splice(idx, 0, child);
    return child;
  }

  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx !== -1) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }

  setAttribute(k: string, v: string): void {
    this.attributes.set(k, v);
  }

  removeAttribute(k: string): void {
    this.attributes.delete(k);
  }

  addEventListener(type: string, fn: (e?: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (e?: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(type: string, payload?: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(payload);
    }
  }
}

class MockText {
  nodeType = 3;
  tagName = "#TEXT";
  nodeValue: string;
  parentNode: MockElement | null = null;
  constructor(text: string) {
    this.nodeValue = text;
  }
  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this as unknown as MockElement);
    if (idx !== -1) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
}

function createMockDocument() {
  return {
    createElement(tag: string) {
      return new MockElement(tag) as unknown as HTMLElement;
    },
    createTextNode(text: string) {
      return new MockText(text) as unknown as Text;
    },
    createDocumentFragment() {
      return new MockElement("#fragment") as unknown as DocumentFragment;
    },
  };
}

function compileAndLoad(source: string) {
  const { code } = compile(source, "App.tsx");
  const names = Array.from(
    code.matchAll(/export (?:const|function) (\w+)/g),
    (m) => m[1],
  );
  const js = code
    .replace(/^import ([\s\S]*?) from ["']levia-js["'];/m, "const $1 = rt;")
    .replace(/export /g, "");
  return new Function("rt", js + "\nreturn {" + names.join(",") + "}")(runtime);
}

describe("@levia/dom: SolidJS-style render() API", () => {
  it("mounts a compiled TSX app into a container, handles events & reactive updates, and disposes cleanly", () => {
    const doc = createMockDocument();
    const container = new MockElement("section");
    const events: string[] = [];

    const mod = compileAndLoad(`
      import { useState, useMemo, useResource, type i32 } from "levia-js";

      export function Counter(props: { onLog: (s: string) => void }) {
        const [count, setCount] = useState<i32>(0);
        const doubled = useMemo<i32>(() => count * 2);

        useResource(
          () => {},
          () => {
            props.onLog("cleanup:" + count);
          },
        );

        return (
          <host
            className="counter"
            textContent={"count=" + count + ",doubled=" + doubled}
            opacity={1}
            data-testid="counter"
            onClick={() => {
              setCount(count + 1);
            }}
          />
        );
      }
    `);

    const dispose = render(
      () => mod.Counter({ onLog: (s: string) => events.push(s) }),
      container as unknown as Element,
      { doc } as RenderOptions,
    );

    expect(container.children).toHaveLength(1);
    const el = container.children[0];
    expect(el.className).toBe("counter");
    expect(el.textContent).toBe("count=0,doubled=0");
    expect(el.style.opacity).toBe("1");
    expect(el.attributes.get("data-testid")).toBe("counter");

    // Dispatch standard lowercase "click" event registered via camelCase onClick
    el.dispatchEvent("click");
    runtime.flush();
    expect(el.textContent).toBe("count=1,doubled=2");

    // SolidJS-style dispose(): removes DOM node, runs useResource dispose, frees archetype, idempotent
    dispose();
    expect(container.children).toHaveLength(0);
    expect(events).toEqual(["cleanup:1"]);
    expect(el.listeners.get("click")?.size ?? 0).toBe(0);

    // Calling dispose() twice is a safe no-op
    dispose();
    expect(events).toEqual(["cleanup:1"]);

    mod.Counter_dispose();
  });

  it("maintains exact DOM sibling order with <List> add, Swap Remove delete, and following static footer", () => {
    const doc = createMockDocument();
    const container = new MockElement("div");

    const mod = compileAndLoad(`
      import { useList, List, type i32 } from "levia-js";

      type RowInit = { label: i32 };

      function Row(props: { label: i32; onRemove: (id: number) => void }) {
        return (
          <host
            kind="row"
            textContent={"row-" + props.label}
            onClick={() => props.onRemove(props.id)}
          />
        );
      }

      export function ListApp() {
        const rows = useList<RowInit>([
          { label: 1 },
          { label: 2 },
          { label: 3 },
          { label: 4 },
        ]);

        return (
          <>
            <host kind="header" textContent="header" onClick={() => rows.add({ label: 5 })} />
            <List of={rows}>
              {(item) => <Row id={item.id} label={item.label} onRemove={rows.remove} />}
            </List>
            <host kind="footer" textContent="footer" />
          </>
        );
      }
    `);

    const dispose = render(
      () => mod.ListApp(),
      container as unknown as Element,
      { doc },
    );

    const texts = () => container.children.map((c) => c.textContent);
    expect(texts()).toMatchInlineSnapshot(`
      [
        "header",
        "row-1",
        "row-2",
        "row-3",
        "row-4",
        "footer",
      ]
    `);

    // Delete non-tail row-2 -> Swap Remove moves row-4 physically, DOM keeps [1, 3, 4]
    container.children[2].dispatchEvent("click");
    runtime.flush();
    expect(texts()).toMatchInlineSnapshot(`
      [
        "header",
        "row-1",
        "row-3",
        "row-4",
        "footer",
      ]
    `);

    // Add row-5 -> inserts BEFORE footer
    container.children[0].dispatchEvent("click");
    runtime.flush();
    expect(texts()).toMatchInlineSnapshot(`
      [
        "header",
        "row-1",
        "row-3",
        "row-4",
        "row-5",
        "footer",
      ]
    `);

    dispose();
    expect(container.children).toHaveLength(0);
    mod.ListApp_dispose();
  });

  it("remounts <If> host BEFORE following static sibling host after false -> true transition", () => {
    const doc = createMockDocument();
    const container = new MockElement("div");

    const mod = compileAndLoad(`
      import { useState, If, type bool } from "levia-js";

      export function ToggleApp() {
        const [show, setShow] = useState<bool>(true);
        return (
          <>
            <host kind="header" textContent="header" onClick={() => { setShow(!show); }} />
            <If when={show} else={<host kind="off" textContent="off" />}>
              <host kind="on" textContent="on" />
            </If>
            <host kind="footer" textContent="footer" />
          </>
        );
      }
    `);

    const dispose = render(
      () => mod.ToggleApp(),
      container as unknown as Element,
      { doc },
    );

    const texts = () => container.children.map((c) => c.textContent);
    expect(texts()).toMatchInlineSnapshot(`
      [
        "header",
        "on",
        "footer",
      ]
    `);

    // Toggle to else branch -> "off" must mount BEFORE "footer"
    container.children[0].dispatchEvent("click");
    runtime.flush();
    expect(texts()).toMatchInlineSnapshot(`
      [
        "header",
        "off",
        "footer",
      ]
    `);

    // Toggle back to then branch -> "on" must remount BEFORE "footer"
    container.children[0].dispatchEvent("click");
    runtime.flush();
    expect(texts()).toMatchInlineSnapshot(`
      [
        "header",
        "on",
        "footer",
      ]
    `);

    dispose();
    expect(container.children).toHaveLength(0);
    mod.ToggleApp_dispose();
  });

  it("supports standard HTML elements (div, span, button) with nested parent-child DOM structure", () => {
    const doc = createMockDocument();
    const container = new MockElement("main");

    const mod = compileAndLoad(`
      import { useState, type i32 } from "levia-js";

      export function Card() {
        const [count, setCount] = useState<i32>(0);
        return (
          <div className="card">
            <span className="label" textContent={"Count: " + count} />
            <button textContent="+" onClick={() => { setCount(count + 1); }} />
          </div>
        );
      }
    `);

    const dispose = render(
      () => mod.Card(),
      container as unknown as Element,
      { doc },
    );

    expect(container.children).toHaveLength(1);
    const cardDiv = container.children[0];
    expect(cardDiv.tagName).toBe("DIV");
    expect(cardDiv.className).toBe("card");
    expect(cardDiv.children.map((c) => c.tagName)).toEqual(["SPAN", "BUTTON"]);
    expect(cardDiv.children[0].textContent).toBe("Count: 0");

    cardDiv.children[1].dispatchEvent("click");
    runtime.flush();
    expect(cardDiv.children[0].textContent).toBe("Count: 1");

    dispose();
    expect(container.children).toHaveLength(0);
    mod.Card_dispose();
  });

  it("supports gpuOnly option blocking non-GPU props", () => {
    const doc = createMockDocument();
    const container = new MockElement("div");
    const adapter = createDomAdapter(container as unknown as HTMLElement, {
      gpuOnly: true,
      doc,
    });
    const el = adapter.createHost();
    adapter.setHostProp(el, "transform", "translate3d(10px, 0, 0)");
    expect((el as unknown as MockElement).style.transform).toBe(
      "translate3d(10px, 0, 0)",
    );
    expect(() => adapter.setHostProp(el, "width", "100px")).toThrow(
      /Non-GPU property blocked/,
    );
  });

  it("supports JSX text children, scalar interpolation (<p>{count}</p>), and mixed #text nodes", () => {
    const doc = createMockDocument();
    const container = new MockElement("section");

    const mod = compileAndLoad(`
      import { useState, useMemo, type i32 } from "levia-js";

      export function Counter() {
        const [count, setCount] = useState<i32>(0);
        const doubled = useMemo<i32>(() => count * 2);

        return (
          <div>
            <p>{count}</p>
            <p>
              Count: {count} (x2 = {doubled})
            </p>
            <div className="mixed">
              Val: <span>{doubled}</span>!
            </div>
            <button onClick={() => { setCount(count + 1); }}>Increment</button>
          </div>
        );
      }
    `);

    const dispose = render(
      () => mod.Counter(),
      container as unknown as Element,
      { doc },
    );

    const root = container.children[0];
    const [pSingle, pInterp, mixedDiv, btn] = root.children;

    // Fast path: pure text / scalar interpolation folds into textContent (zero child Text nodes)
    expect(pSingle.children).toHaveLength(0);
    expect(pSingle.textContent).toBe("0");
    expect(pInterp.children).toHaveLength(0);
    expect(pInterp.textContent).toBe("Count: 0 (x2 = 0)");
    expect(btn.children).toHaveLength(0);
    expect(btn.textContent).toBe("Increment");

    // Mixed path: text + element siblings use #text nodes
    expect(mixedDiv.children).toHaveLength(3);
    expect((mixedDiv.children[0] as unknown as MockText).nodeValue).toBe("Val: ");
    expect(mixedDiv.children[1].tagName).toBe("SPAN");
    expect(mixedDiv.children[1].textContent).toBe("0");
    expect((mixedDiv.children[2] as unknown as MockText).nodeValue).toBe("!");

    btn.dispatchEvent("click");
    runtime.flush();
    expect(pSingle.textContent).toBe("1");
    expect(pInterp.textContent).toBe("Count: 1 (x2 = 2)");
    expect(mixedDiv.children[1].textContent).toBe("2");

    dispose();
    expect(container.children).toHaveLength(0);
    mod.Counter_dispose();
  });

  it("mounts <Child /> inside parent elements and <List> rows inside <tbody> even with trailing outer siblings", () => {
    const doc = createMockDocument();
    const container = new MockElement("main");

    const mod = compileAndLoad(`
      import { useList, List, type i32 } from "levia-js";

      type RowItem = { n: i32 };

      function ActionBtn(props: { onAdd: () => void }) {
        return <button onClick={() => props.onAdd()}>Add</button>;
      }

      function TableRow(props: { n: i32 }) {
        return (
          <tr>
            <td>{props.n}</td>
          </tr>
        );
      }

      export function App() {
        const rows = useList<RowItem>([{ n: 1 }, { n: 2 }]);
        return (
          <div className="container">
            <div className="toolbar">
              <ActionBtn onAdd={() => { rows.add({ n: 3 }); }} />
            </div>
            <table>
              <tbody>
                <List of={rows}>
                  {(it) => <TableRow n={it.n} />}
                </List>
              </tbody>
            </table>
            <span className="after">tail</span>
          </div>
        );
      }
    `);

    const dispose = render(
      () => mod.App(),
      container as unknown as Element,
      { doc },
    );

    expect(container.children).toHaveLength(1);
    const rootDiv = container.children[0];
    expect(rootDiv.children.map((c) => c.tagName)).toEqual(["DIV", "TABLE", "SPAN"]);

    const toolbar = rootDiv.children[0];
    expect(toolbar.children.map((c) => c.tagName)).toEqual(["BUTTON"]);
    expect(toolbar.children[0].textContent).toBe("Add");

    const tbody = rootDiv.children[1].children[0];
    expect(tbody.tagName).toBe("TBODY");
    expect(tbody.children.map((tr) => tr.tagName)).toEqual(["TR", "TR"]);
    expect(tbody.children.map((tr) => tr.children[0].textContent)).toEqual(["1", "2"]);

    // Dynamically add a 3rd row -> must append inside <tbody> without touching outer <span>
    toolbar.children[0].dispatchEvent("click");
    runtime.flush();
    expect(tbody.children.map((tr) => tr.children[0].textContent)).toEqual(["1", "2", "3"]);
    expect(rootDiv.children[2].tagName).toBe("SPAN");

    dispose();
    expect(container.children).toHaveLength(0);
    mod.App_dispose();
  });

  it("keyed list.swap(idA, idB) moves exact DOM <tr> nodes in place (non-adjacent and adjacent) without recreating them", () => {
    const doc = createMockDocument();
    const container = new MockElement("main");

    const mod = compileAndLoad(`
      import { useList, List, type i32 } from "levia-js";

      type RowItem = { n: i32 };

      function Row(props: { n: i32 }) {
        return (
          <tr>
            <td>{props.n}</td>
          </tr>
        );
      }

      export function App() {
        const rows = useList<RowItem>([
          { n: 0 },
          { n: 1 },
          { n: 2 },
          { n: 3 },
          { n: 4 },
        ]);

        return (
          <div>
            <button
              id="swap-far"
              onClick={() => {
                if (rows.length > 4) {
                  rows.swap(rows.at(1)!.id, rows.at(4)!.id);
                }
              }}
            >
              Swap Far
            </button>
            <button
              id="swap-adj"
              onClick={() => {
                if (rows.length > 2) {
                  rows.swap(rows.at(1)!.id, rows.at(2)!.id);
                }
              }}
            >
              Swap Adj
            </button>
            <table>
              <tbody>
                <List of={rows}>
                  {(it) => <Row n={it.n} />}
                </List>
              </tbody>
            </table>
          </div>
        );
      }
    `);

    const dispose = render(
      () => mod.App(),
      container as unknown as Element,
      { doc },
    );

    const root = container.children[0];
    const [btnFar, btnAdj, table] = root.children;
    const tbody = table.children[0];

    const initialTrs = [...tbody.children];
    expect(tbody.children.map((tr) => tr.children[0].textContent)).toEqual([
      "0",
      "1",
      "2",
      "3",
      "4",
    ]);

    // Non-adjacent swap: index 1 <-> index 4
    btnFar.dispatchEvent("click");
    runtime.flush();
    expect(tbody.children.map((tr) => tr.children[0].textContent)).toEqual([
      "0",
      "4",
      "2",
      "3",
      "1",
    ]);
    // Keyed identity check: exact same DOM <tr> objects moved!
    expect(tbody.children[1]).toBe(initialTrs[4]);
    expect(tbody.children[4]).toBe(initialTrs[1]);

    // Adjacent swap: index 1 <-> index 2
    btnAdj.dispatchEvent("click");
    runtime.flush();
    expect(tbody.children.map((tr) => tr.children[0].textContent)).toEqual([
      "0",
      "2",
      "4",
      "3",
      "1",
    ]);
    expect(tbody.children[1]).toBe(initialTrs[2]);
    expect(tbody.children[2]).toBe(initialTrs[4]);

    dispose();
    expect(container.children).toHaveLength(0);
    mod.App_dispose();
  });

  it("batches consecutive root inserts via DocumentFragment inside beginCommit/endCommit and flushes before out-of-order ops", () => {
    let fragmentsCreated = 0;
    const baseDoc = createMockDocument();
    const doc = {
      ...baseDoc,
      createDocumentFragment() {
        fragmentsCreated++;
        return baseDoc.createDocumentFragment();
      },
    };
    const container = new MockElement("tbody");
    const adapter = createDomAdapter(container as unknown as HTMLElement, { doc });

    // Single insert does NOT allocate a DocumentFragment
    adapter.beginCommit!();
    const a = adapter.createHost("tr");
    adapter.setHostProp(a, "textContent", "a");
    adapter.insertHost!(a, undefined, undefined);
    adapter.endCommit!();
    expect(fragmentsCreated).toBe(0);
    expect(container.children.map((c) => c.textContent)).toEqual(["a"]);

    // Multiple consecutive appends to same parent batch into 1 DocumentFragment
    adapter.beginCommit!();
    const b = adapter.createHost("tr");
    adapter.setHostProp(b, "textContent", "b");
    const c = adapter.createHost("tr");
    adapter.setHostProp(c, "textContent", "c");
    const d = adapter.createHost("tr");
    adapter.setHostProp(d, "textContent", "d");
    adapter.insertHost!(b, undefined, undefined);
    adapter.insertHost!(c, undefined, undefined);
    adapter.insertHost!(d, undefined, undefined);
    // Not yet flushed to container until endCommit or barrier op
    expect(container.children.map((n) => n.textContent)).toEqual(["a"]);
    adapter.endCommit!();
    expect(fragmentsCreated).toBe(1);
    expect(container.children.map((n) => n.textContent)).toEqual(["a", "b", "c", "d"]);

    // Insert with `before` flushes pending batch first so DOM order is exact
    adapter.beginCommit!();
    const e = adapter.createHost("tr");
    adapter.setHostProp(e, "textContent", "e");
    const f = adapter.createHost("tr");
    adapter.setHostProp(f, "textContent", "f");
    adapter.insertHost!(e, undefined, undefined);
    adapter.insertHost!(f, undefined, b);
    adapter.endCommit!();
    expect(container.children.map((n) => n.textContent)).toEqual([
      "a",
      "f",
      "b",
      "c",
      "d",
      "e",
    ]);
  });
});
