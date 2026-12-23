import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { compile } from "../parse.ts";
import { loadSource } from "./compiled-module.ts";

interface OrderedHost {
  id: number;
  props: Record<string, unknown>;
  removed: boolean;
}

function createOrderedDomHarness() {
  let seq = 0;
  const dom: OrderedHost[] = [];
  const prev = runtime.setHostAdapter({
    createHost(tag?: string, info?: runtime.HostMountInfo<OrderedHost>): OrderedHost {
      void tag;
      const node: OrderedHost = { id: ++seq, props: {}, removed: false };
      if (info?.before) {
        const idx = dom.indexOf(info.before);
        if (idx !== -1) dom.splice(idx, 0, node);
        else dom.push(node);
      } else {
        dom.push(node);
      }
      return node;
    },
    setHostProp(host: OrderedHost, key: string, value: unknown) {
      host.props[key] = value;
    },
    removeHost(host: OrderedHost) {
      host.removed = true;
      const idx = dom.indexOf(host);
      if (idx !== -1) dom.splice(idx, 1);
    },
  });
  return {
    dom,
    restore() {
      runtime.setHostAdapter(prev);
    },
  };
}

describe("Levia Design 2.4 & 3.3 & 5.1.5: useList, <List>, Swap Remove & DOM Order", () => {
  it("validates useList<T> schema and forbids custom ids or init-time list commands", () => {
    expect(() =>
      compile(
        `
        import { useList, type i32 } from "levia-js";
        export function BadScalar() {
          const xs = useList<i32>();
          return <host />;
        }
        `,
        "BadScalar.tsx",
      ),
    ).toThrow(/id: number|struct/);

    expect(() =>
      compile(
        `
        import { useList, type f32 } from "levia-js";
        type HasId = { id: number; x: f32 };
        export function BadHasId() {
          const xs = useList<HasId>();
          return <host />;
        }
        `,
        "BadHasId.tsx",
      ),
    ).toThrow(/omit "id"/);

    expect(() =>
      compile(
        `
        import { useList, type i32 } from "levia-js";
        type Item = { v: i32 };
        export function BadInitId() {
          const xs = useList<Item>([{ id: 1 as any, v: 10 }]);
          return <host />;
        }
        `,
        "BadInitId.tsx",
      ),
    ).toThrow(/omit "id"/);

    expect(() =>
      compile(
        `
        import { useList, type i32 } from "levia-js";
        type Item = { v: i32 };
        export function BadInitAdd() {
          const xs = useList<Item>();
          xs.add({ v: 1 });
          return <host />;
        }
        `,
        "BadInitAdd.tsx",
      ),
    ).toThrow(/initialization|add/);
  });

  it("mounts initial items immediately, supports add/remove/clear, same-batch add+remove skips mount & cleanup, and preserves DOM order after swap remove", () => {
    const harness = createOrderedDomHarness();
    const mountLog: number[] = [];
    const cleanupLog: number[] = [];

    try {
      const mod = loadSource(`
        import { useState, useList, useResource, List, type i32 } from "levia-js";

        type CardInit = { label: i32 };

        function Card(props: {
          label: i32;
          onDestroy: (id: number) => void;
          onMount: (label: number) => void;
          onClean: (label: number) => void;
        }) {
          const [clicks, setClicks] = useState<i32>(0);
          useResource(
            () => {
              props.onMount(props.label);
            },
            () => {
              props.onClean(props.label);
            },
          );

          return (
            <host
              kind="card"
              label={props.label}
              itemId={props.id}
              clicks={clicks}
              onClick={() => { setClicks(clicks + 1); }}
              onDelete={() => { props.onDestroy(props.id); }}
            />
          );
        }

        export function App(props: {
          onMount: (label: number) => void;
          onClean: (label: number) => void;
        }) {
          const cards = useList<CardInit>([
            { label: 1 },
            { label: 2 },
            { label: 3 },
            { label: 4 },
            { label: 5 },
          ]);

          return (
            <>
              <host
                kind="root"
                onAdd={(label: number) => cards.add({ label })}
                onAddAndRemove={(label: number) => {
                  const id = cards.add({ label });
                  cards.remove(id);
                }}
                onClearAndAdd={(label: number) => {
                  cards.clear();
                  cards.add({ label });
                }}
                onRemoveById={(id: number) => {
                  cards.remove(id);
                }}
              />
              <List of={cards}>
                {(item) => (
                  <Card
                    id={item.id}
                    label={item.label}
                    onDestroy={cards.remove}
                    onMount={props.onMount}
                    onClean={props.onClean}
                  />
                )}
              </List>
            </>
          );
        }
      `);

      const root = mod.App({
        onMount: (l: number) => mountLog.push(l),
        onClean: (l: number) => cleanupLog.push(l),
      });

      // Initial items visible on mount round in logical order 1,2,3,4,5
      expect(mountLog).toEqual([1, 2, 3, 4, 5]);
      const cardNodes = () => harness.dom.filter((n) => n.props.kind === "card");
      expect(cardNodes().map((n) => n.props.label)).toEqual([1, 2, 3, 4, 5]);

      // Click card 5 (tail item) so it has local state clicks = 1
      const card5 = cardNodes()[4];
      (card5.props.onClick as () => void)();
      runtime.flush();
      expect(card5.props.clicks).toBe(1);

      // Delete non-tail card 2 (index 1):
      // Physical table swaps card 5 into row 1, but card 5 must NOT re-init,
      // keeps clicks = 1, and DOM order must stay [1, 3, 4, 5]!
      const card2 = cardNodes()[1];
      const staleCard2Click = card2.props.onClick as () => void;
      const card2Id = card2.props.itemId;
      (card2.props.onDelete as () => void)();
      runtime.flush();

      expect(cleanupLog).toEqual([2]);
      expect(mountLog).toEqual([1, 2, 3, 4, 5]); // card 5 was NOT re-mounted!
      expect(cardNodes().map((n) => n.props.label)).toEqual([1, 3, 4, 5]);
      expect(card5.props.clicks).toBe(1);

      // Clicking card 5 after it moved to row 1 still updates card 5 accurately!
      (card5.props.onClick as () => void)();
      runtime.flush();
      expect(card5.props.clicks).toBe(2);

      // Stale callback from deleted card 2 is silently dropped (does not corrupt card 5)
      staleCard2Click();
      runtime.flush();
      expect(card5.props.clicks).toBe(2);

      // Same-batch add + remove: never mounted, never cleaned up
      root.props.onAddAndRemove(99);
      runtime.flush();
      expect(mountLog).toEqual([1, 2, 3, 4, 5]);
      expect(cleanupLog).toEqual([2]);
      expect(cardNodes().map((n) => n.props.label)).toEqual([1, 3, 4, 5]);

      // Stale remove of already-deleted card2Id is a no-op
      root.props.onRemoveById(card2Id);
      runtime.flush();
      expect(cardNodes().map((n) => n.props.label)).toEqual([1, 3, 4, 5]);

      // Add a new item (6) -> appended at logical end
      root.props.onAdd(6);
      runtime.flush();
      expect(cardNodes().map((n) => n.props.label)).toEqual([1, 3, 4, 5, 6]);

      // Clear and then add 100 in same batch
      root.props.onClearAndAdd(100);
      runtime.flush();
      expect(cardNodes().map((n) => n.props.label)).toEqual([100]);
      expect(cleanupLog.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
    } finally {
      harness.restore();
    }
  });
});
