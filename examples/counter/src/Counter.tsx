/** @jsxImportSource @levia/dom */
import { useMemo, useSource } from "levia-js";

export function Counter() {
  const count = useSource<number>(0);
  const doubled = useMemo<number>(() => count * 2);

  return (
    <div className="card">
      <p>
        Count: {count} (x2 = {doubled})
      </p>
      <div className="actions">
        <button
          onClick={() => {
            count.next = count + 1;
          }}
        >
          Increment
        </button>
        <button
          className="secondary"
          onClick={() => {
            count.next = 0;
          }}
        >
          Reset
        </button>
      </div>
    </div>
  );
}
