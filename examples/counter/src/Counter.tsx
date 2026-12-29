/** @jsxImportSource @levia/dom */
import { useMemo, useState } from "levia-js";

export function Counter() {
  const [count, setCount] = useState<number>(0);
  const doubled = useMemo<number>(() => {
    console.log("Calculating doubled value");
    return count * 2;
  });

  return (
    <div className="card">
      <p>
        Count: {count} (x2 = {doubled})
      </p>
      <div className="actions">
        <button
          onClick={() => {
            setCount(count + 1);
          }}
        >
          Increment
        </button>
        <button
          className="secondary"
          onClick={() => {
            setCount(0);
          }}
        >
          Reset
        </button>
      </div>
    </div>
  );
}
