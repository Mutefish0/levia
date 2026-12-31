/** @jsxImportSource @levia/dom */
import { useMemo, useState, type Reactive } from "levia-js";

export function ChildCounter(props: { multiplier: Reactive<number> }) {
  const [local, setLocal] = useState<number>(0);
  // 试试把这里的 `local * props.multiplier` 改成 `local * props.multiplier + 100`
  const computed = useMemo<number>(() => local * props.multiplier);

  return (
    <div className="block">
      <h3>ChildCounter (跨文件子组件)</h3>
      <div>
        local = <strong>{local}</strong>, computed = <strong>{computed}</strong>
      </div>
      <div className="row">
        <button onClick={() => setLocal((n) => n + 1)}>Child +1</button>
        <button className="secondary" onClick={() => setLocal(0)}>
          Reset Child
        </button>
      </div>
    </div>
  );
}
