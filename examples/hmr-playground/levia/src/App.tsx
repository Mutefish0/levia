/** @jsxImportSource @levia/dom */
import { List, useEffect, useList, useMemo, useResource, useState } from "levia-js";
import { ChildCounter } from "./ChildCounter.tsx";

export function App() {
  // 试试调换下面两个 useState 的顺序！
  const [count, setCount] = useState<number>(0);
  const [multiplier, setMultiplier] = useState<number>(2);
  const [pos, setPos] = useState<{ x: number; y: number }>({ x: 1, y: 2 });
  const items = useList<{ label: string; value: number }>([{ label: "Alpha", value: 10 }]);

  const doubled = useMemo<number>(() => count * multiplier);

  // 1. 改其他文案/样式保存：这个 useEffect 不会重跑；改这里面的 log 文案保存：立刻重跑！
  useEffect(() => {
    console.log("[Levia useEffect] count =", count);
  }, [count]);

  // 2. 改其他文案/样式保存：conn.id 不变、零 DISPOSE/CREATE；改 create 内部逻辑保存：旧资源 DISPOSE、新资源 CREATE！
  const conn = useResource(
    () => {
      const id = Math.floor(Math.random() * 1000);
      console.log("[Levia useResource] CREATE conn #" + id);
      return { id, createdAt: new Date().toLocaleTimeString() };
    },
    (c) => {
      console.log("[Levia useResource] DISPOSE conn #" + c.id);
    },
  );

  return (
    <div className="app-card">
      <div className="block">
        <h3>Root State (标量 + Record)</h3>
        <div>
          count = <strong>{count}</strong>, multiplier = <strong>{multiplier}</strong>, product ={" "}
          <strong>{doubled}</strong>
        </div>
        <div>
          pos = (<strong>{pos.x}</strong>, <strong>{pos.y}</strong>)
        </div>
        <div className="row">
          <button onClick={() => setCount((c) => c + 1)}>Count +1</button>
          <button onClick={() => setMultiplier((m) => m + 1)}>Multiplier +1</button>
          <button onClick={() => setPos((p) => ({ x: p.x + 1, y: p.y + 2 }))}>Move Pos</button>
        </div>
      </div>

      {/* 试试在这里插入一个新元素或新组件，观察 ChildCounter 的状态是否保留 */}
      <ChildCounter multiplier={multiplier} />

      <div className="block">
        <h3>Dynamic List (useList)</h3>
        <div className="row">
          <button
            onClick={() =>
              items.add({
                label: `Item #${items.length + 1}`,
                value: (items.length + 1) * 10,
              })
            }
          >
            Add Item
          </button>
          <button className="secondary" onClick={() => items.clear()}>
            Clear
          </button>
        </div>
        <ul className="list">
          <List of={items}>
            {(item) => (
              <li>
                {item.label} — {item.value}
              </li>
            )}
          </List>
        </ul>
      </div>

      <div className="block">
        <h3>Resource &amp; Effect (打开 Console 观察)</h3>
        <div>
          conn = <strong>#{conn.id}</strong> (created at <strong>{conn.createdAt}</strong>)
        </div>
      </div>

      <div className="block">
        <h3>Uncontrolled DOM Input (观察焦点/草稿)</h3>
        <input placeholder="在这里打字后触发 HMR，观察焦点与输入内容..." />
      </div>
    </div>
  );
}
