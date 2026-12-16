// node bench/entities.mjs 1000000 --frames
// Keep changes and the first scan in the same sample, without warm scans between.
export function runFrames({
  tables,
  n,
  reset,
  mutate,
  shuffle,
  workload,
  verify,
}) {
  const rounds = 100;
  const scenarios = [
    ["tail", 1, n - 1],
    ["middle", 1, n / 2],
    ["head", 1, 0],
    ["1%", Math.floor(n / 100)],
    ["20%", Math.floor(n / 5)],
  ];
  // Exercise all mutation paths before measuring long loops.
  for (const t of tables) {
    reset(t);
    for (let i = 0; i < 100; i++) {
      const positions =
        i % 2 ? Int32Array.of(n - 3) : Int32Array.of(n - 4, n - 2);
      const ids = positions.map(
        (j) => t.id[t.mode === "order" ? t.order[j] : j],
      );
      if (t.mode === "holes" || t.mode === "swap") break;
      mutate(t, { positions, ids });
    }
  }
  console.log(
    "scenario mode change50 change95 hook50 total50 total95 max over8.33 over16.67",
  );
  for (const [label, k, start] of scenarios) {
    const w = workload(k, 1, start);
    const samples = new Map(tables.map((t) => [t, []]));
    for (let r = -10; r < rounds; r++) {
      if (r === 0) console.log("BEGIN", label);
      for (const t of shuffle(tables.slice())) {
        reset(t);
        const before = performance.now();
        mutate(t, w.batches[0]);
        const mid = performance.now();
        t.run(t.end);
        const after = performance.now();
        if (r >= 0)
          samples.get(t).push([mid - before, after - mid, after - before]);
        verify(t, w);
      }
    }
    for (const [t, values] of samples) {
      const q = (i, p) =>
        values
          .map((v) => v[i])
          .sort((a, b) => a - b)
          [Math.ceil(rounds * p) - 1].toFixed(4);
      const over = (hz) => values.filter((v) => v[2] > 1000 / hz).length;
      console.log(
        label,
        t.mode,
        q(0, 0.5),
        q(0, 0.95),
        q(1, 0.5),
        q(2, 0.5),
        q(2, 0.95),
        q(2, 1),
        over(120),
        over(60),
      );
    }
  }
}
