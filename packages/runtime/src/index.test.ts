import { afterEach, describe, expect, it } from "vitest";
import {
  createHost,
  createRowSelection,
  createTable,
  defineOperator,
  flush,
  flushPass,
  flushSync,
  registerCompact,
  registerFinalizer,
  registerRowMutations,
  registerSink,
  registerStagingCommit,
  removeHost,
  scheduleFlush,
  setHostAdapter,
  setHostProp,
} from "./index.ts";

const disposers: Array<() => void> = [];

afterEach(() => {
  while (disposers.length > 0) {
    disposers.pop()!();
  }
});

describe("levia: Swap-Delete Table & Generational RowId Safety", () => {
  it("allocates dense rows, swaps tail on free, updates id/row maps, and preserves generations", () => {
    const arch = createTable({
      hp: "i32",
      x: "f32",
      host: "ref",
    }, 4);

    const ids: number[] = [];
    for (let i = 0; i < 6; i++) {
      const id = arch.alloc();
      ids.push(id);
      const row = arch.idToRow[id];
      arch.cols.hp[row] = 100 + i;
      arch.cols.x[row] = i * 0.5;
      arch.cols.host[row] = { idx: i };
    }

    expect(arch.count).toBe(6);
    expect(arch.rowToId[5]).toBe(ids[5]);
    expect(arch.idToRow[ids[5]]).toBe(5);

    // Free non-tail id[1]: tail id[5] moves into row 1
    const oldGen1 = arch.gen[ids[1]];
    const oldGen5 = arch.gen[ids[5]];
    arch.free(ids[1]);

    expect(arch.count).toBe(5);
    expect(arch.alive[ids[1]]).toBe(0);
    expect(arch.idToRow[ids[1]]).toBe(-1);
    expect(arch.gen[ids[1]]).toBe(oldGen1 + 1);

    // Tail entity moved cleanly without changing its id or generation
    expect(arch.alive[ids[5]]).toBe(1);
    expect(arch.gen[ids[5]]).toBe(oldGen5);
    expect(arch.idToRow[ids[5]]).toBe(1);
    expect(arch.rowToId[1]).toBe(ids[5]);
    expect(arch.cols.hp[1]).toBe(105);
    expect(arch.cols.x[1]).toBe(2.5);
    expect(arch.cols.host[1]).toEqual({ idx: 5 });
    expect(arch.cols.host[5]).toBeNull();

    // Next alloc reuses freed id[1] at the tail row 5, keeping incremented generation
    const reused = arch.alloc();
    expect(reused).toBe(ids[1]);
    expect(arch.idToRow[reused]).toBe(5);
    expect(arch.rowToId[5]).toBe(reused);
    expect(arch.gen[reused]).toBe(oldGen1 + 1);
  });

  it("increments alive generations on reset() without zeroing gen", () => {
    const arch = createTable({ x: "i32" });
    const a = arch.alloc();
    const b = arch.alloc();
    arch.free(a);
    const genA = arch.gen[a];
    const genB = arch.gen[b];

    arch.reset();
    expect(arch.count).toBe(0);
    expect(arch.gen[a]).toBe(genA);
    expect(arch.gen[b]).toBe(genB + 1);
    expect(arch.alive[b]).toBe(0);
  });
});

describe("levia: Streaming DB Fixed-Point Scheduler", () => {
  it("runs beginCommit/endCommit around flushSinks once at convergence in exact phase order", () => {
    const order: string[] = [];
    const prevAdapter = setHostAdapter({
      createHost: () => ({ props: {} }),
      setHostProp: () => {},
      beginCommit: () => order.push("beginCommit"),
      endCommit: () => order.push("endCommit"),
    });

    try {
      disposers.push(registerStagingCommit(() => order.push("staging")));
      disposers.push(registerRowMutations(() => order.push("mutations")));
      disposers.push(defineOperator(() => order.push("op1")));
      disposers.push(defineOperator(() => order.push("op2")));
      disposers.push(registerSink(() => order.push("sink")));
      disposers.push(registerFinalizer(() => order.push("finalizer")));
      disposers.push(registerCompact(() => order.push("compact")));

      // Idle flush with nothing scheduled should not fire callbacks
      flush();
      expect(order).toEqual([]);

      scheduleFlush();
      flush();

      expect(order).toEqual([
        "staging",
        "mutations",
        "op1",
        "op2",
        "beginCommit",
        "sink",
        "endCommit",
        "finalizer",
        "compact",
      ]);
    } finally {
      setHostAdapter(prevAdapter);
    }
  });

  it("batches multiple scheduleFlush() calls into a single microtask pass", async () => {
    let runs = 0;
    disposers.push(defineOperator(() => { runs++; }));

    scheduleFlush();
    scheduleFlush();
    scheduleFlush();

    expect(runs).toBe(0);
    await Promise.resolve();
    expect(runs).toBe(1);
  });

  it("does not re-enter flushPass() when scheduleFlush() is called during pass and defers commit until convergence", () => {
    const arch = createTable({ x: "i32", x_next: "i32", x_prev: "i32" });
    const id = arch.alloc();
    const trace: number[] = [];
    let commitCount = 0;

    disposers.push(
      registerStagingCommit(() => {
        for (let r = 0; r < arch.count; r++) {
          arch.cols.x_prev[r] = arch.cols.x[r];
          arch.cols.x[r] = arch.cols.x_next[r];
        }
      }),
    );

    disposers.push(
      defineOperator(() => {
        for (let r = 0; r < arch.count; r++) {
          if (!Object.is(arch.cols.x_prev[r], arch.cols.x[r])) {
            const val = arch.cols.x[r];
            trace.push(val);
            if (val === 1) {
              arch.cols.x_next[r] = 2;
              scheduleFlush();
            }
          }
        }
      }),
    );

    disposers.push(
      registerSink(() => {
        commitCount++;
      }),
    );

    arch.cols.x_next[arch.idToRow[id]] = 1;
    scheduleFlush();
    flushPass();

    expect(trace).toEqual([1]);
    expect(commitCount).toBe(0);
    expect(arch.cols.x[arch.idToRow[id]]).toBe(1);
    expect(arch.cols.x_next[arch.idToRow[id]]).toBe(2);

    flushPass();
    expect(trace).toEqual([1, 2]);
    expect(commitCount).toBe(1);
    expect(arch.cols.x[arch.idToRow[id]]).toBe(2);
  });

  it("flushSync(steps) converges dataflow after each step and commits hosts once at the end", () => {
    const arch = createTable({ x: "i32", x_next: "i32", x_prev: "i32", doubled: "i32" });
    const id = arch.alloc();
    const row = () => arch.idToRow[id];
    const events: string[] = [];

    const prevAdapter = setHostAdapter({
      createHost: () => ({ props: {} }),
      setHostProp: () => {},
      beginCommit: () => events.push("beginCommit"),
      endCommit: () => events.push("endCommit"),
    });

    try {
      disposers.push(
        registerStagingCommit(() => {
          for (let r = 0; r < arch.count; r++) {
            arch.cols.x_prev[r] = arch.cols.x[r];
            arch.cols.x[r] = arch.cols.x_next[r];
          }
        }),
      );

      disposers.push(
        defineOperator(() => {
          for (let r = 0; r < arch.count; r++) {
            if (!Object.is(arch.cols.x_prev[r], arch.cols.x[r])) {
              const val = arch.cols.x[r];
              arch.cols.doubled[r] = val * 2;
              events.push(`op:${val}`);
              // Multi-pass inside step a: 1 -> 2
              if (val === 1) {
                arch.cols.x_next[r] = 2;
                scheduleFlush();
              }
            }
          }
        }),
      );

      disposers.push(registerSink(() => events.push(`sink:${arch.cols.doubled[row()]}`)));
      disposers.push(registerFinalizer(() => events.push("finalizer")));
      disposers.push(registerCompact(() => events.push("compact")));

      flushSync([
        () => {
          events.push("step:a");
          arch.cols.x_next[row()] = 1;
          scheduleFlush();
        },
        () => {
          // Step b sees a's fully converged state (1 -> 2, doubled = 4) before any host commit
          events.push(`step:b:doubled=${arch.cols.doubled[row()]}`);
          arch.cols.x_next[row()] = arch.cols.doubled[row()] + 1; // 5
          scheduleFlush();
        },
        () => {
          // Step c sees b's converged state (5, doubled = 10)
          events.push(`step:c:doubled=${arch.cols.doubled[row()]}`);
          arch.cols.x_next[row()] = arch.cols.doubled[row()]; // 10
          scheduleFlush();
        },
      ]);
      events.push("finished");

      expect(events).toEqual([
        "step:a",
        "op:1",
        "op:2",
        "step:b:doubled=4",
        "op:5",
        "step:c:doubled=10",
        "op:10",
        "beginCommit",
        "sink:20",
        "endCommit",
        "finalizer",
        "compact",
        "finished",
      ]);
    } finally {
      setHostAdapter(prevAdapter);
    }
  });

  it("flushSync([]) skips commit when no work is scheduled and still commits prior work if a later step throws", () => {
    let commits = 0;
    disposers.push(registerSink(() => { commits++; }));

    flushSync([]);
    expect(commits).toBe(0);

    expect(() =>
      flushSync([
        () => {
          scheduleFlush();
        },
        () => {
          throw new Error("boom");
        },
      ]),
    ).toThrow("boom");

    // Step 1's committed dataflow was still flushed to sinks in finally
    expect(commits).toBe(1);
  });

  it("flushSync throws if called re-entrantly during an active flush", () => {
    expect(() =>
      flushSync([
        () => {
          flushSync([]);
        },
      ]),
    ).toThrow(/cannot be called while a flush is already in progress/);
  });

  it("supports default host creation, prop updates, and removal", () => {
    const host = createHost();
    setHostProp(host, "value", 42);
    expect(host.props.value).toBe(42);
    removeHost(host);
    expect(host.removed).toBe(true);
  });

  it("tracks sparse dirty rows with deduplication, dynamic growth, threshold degradation, and O(|delta|) clear", () => {
    const sel = createRowSelection(8);
    // Mark sparse rows with deduplication & dynamic capacity growth beyond initial 8
    sel.mark(5, 100);
    sel.mark(5, 100);
    sel.mark(90, 100);
    expect(sel.all).toBe(false);
    expect(sel.count).toBe(2);
    expect(Array.from(sel.rows.slice(0, sel.count))).toEqual([5, 90]);

    // Clear resets count/all and cleans marks so same rows can be marked again
    sel.clear();
    expect(sel.all).toBe(false);
    expect(sel.count).toBe(0);
    sel.mark(5, 100);
    expect(sel.count).toBe(1);

    // Exceeding threshold (100 >>> 3 = 12) degrades cleanly to all = true
    for (let i = 0; i < 20; i++) sel.mark(i, 100);
    expect(sel.all).toBe(true);
    expect(sel.count).toBe(0);

    // Clear restores sparse tracking cleanly without stale marks
    sel.clear();
    expect(sel.all).toBe(false);
    sel.mark(0, 100);
    sel.mark(19, 100);
    expect(sel.all).toBe(false);
    expect(sel.count).toBe(2);
    expect(Array.from(sel.rows.slice(0, sel.count))).toEqual([0, 19]);
  });
});
