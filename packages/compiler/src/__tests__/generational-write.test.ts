import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { loadSource } from "./compiled-module.ts";

describe("Levia Generational Write Safety", () => {
  it("drops stale callbacks after unmount and slot reuse, while allowing fresh callbacks", () => {
    const mod = loadSource(`
      import { useState, type i32 } from "levia-js";

      export function Counter() {
        const [count, setCount] = useState<i32>(0);
        return (
          <host
            count={count}
            onInc={() => { setCount(count + 1); }}
          />
        );
      }
    `);

    const h0 = mod.Counter();
    const staleInc = h0.props.onInc as () => void;
    staleInc();
    runtime.flush();
    expect(h0.props.count).toBe(1);

    // Unmount entity 0 -> free(0) increments gen[0]
    mod.Counter_unmount(0);
    runtime.flush();
    expect(mod.Counter_Table.count).toBe(0);

    // Mount new instance reusing id 0 with incremented gen
    const h1 = mod.Counter();
    expect(h1.props.count).toBe(0);

    // Stale callback from old instance must be silently dropped
    staleInc();
    runtime.flush();
    expect(h1.props.count).toBe(0);

    // Fresh callback works
    h1.props.onInc();
    runtime.flush();
    expect(h1.props.count).toBe(1);
  });
});
