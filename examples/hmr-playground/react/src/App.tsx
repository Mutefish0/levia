/** @jsxImportSource react */
import { useMemo, useState } from "react";
import { ChildCounter } from "./ChildCounter.tsx";

export function App() {
  // 试试调换下面两个 useState 的顺序！
  const [count, setCount] = useState(0);
  const [multiplier, setMultiplier] = useState(2);
  const [pos, setPos] = useState({ x: 1, y: 2 });
  const [items, setItems] = useState<Array<{ id: number; label: string; value: number }>>([
    { id: 1, label: "Alpha", value: 10 },
  ]);

  const doubled = useMemo(() => count * multiplier, [count, multiplier]);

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
        <h3>Dynamic List (useState Array)</h3>
        <div className="row">
          <button
            onClick={() =>
              setItems((prev) => [
                ...prev,
                {
                  id: prev.length + 1,
                  label: `Item #${prev.length + 1}`,
                  value: (prev.length + 1) * 10,
                },
              ])
            }
          >
            Add Item
          </button>
          <button className="secondary" onClick={() => setItems([])}>
            Clear
          </button>
        </div>
        <ul className="list">
          {items.map((item) => (
            <li key={item.id}>
              {item.label} — {item.value}
            </li>
          ))}
        </ul>
      </div>

      <div className="block">
        <h3>Uncontrolled DOM Input (观察焦点/草稿)</h3>
        <input placeholder="在这里打字后触发 HMR，观察焦点与输入内容..." />
      </div>
    </div>
  );
}
