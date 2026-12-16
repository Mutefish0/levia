import { generateParticles, type Framework } from "./types.ts";
import { mountLevia } from "./levia/App.tsx";
import { mountSolid } from "./solid/App.tsx";
import { mountReact } from "./react/App.tsx";

const stage = document.getElementById("stage")!;
const statFps = document.getElementById("stat-fps")!;
const statAvg = document.getElementById("stat-avg")!;
const statP99 = document.getElementById("stat-p99")!;
const statMount = document.getElementById("stat-mount")!;
const statHeap = document.getElementById("stat-heap")!;

let currentFw: Framework = "levia";
let currentCount = 10000;

let activeUnmount: (() => void) | null = null;
let monitorRafId = 0;

// 旁路帧率与帧间隔采样（不干预任何框架的渲染调度）
const frameDeltas: number[] = [];
let frameCounter = 0;
let lastFrameTime = 0;
let lastReportTime = 0;

function stopMonitor(): void {
  if (monitorRafId !== 0) {
    cancelAnimationFrame(monitorRafId);
    monitorRafId = 0;
  }
}

function startMonitor(): void {
  stopMonitor();
  frameDeltas.length = 0;
  frameCounter = 0;
  lastFrameTime = 0;
  lastReportTime = performance.now();

  const tick = (now: number) => {
    if (lastFrameTime > 0) {
      const delta = now - lastFrameTime;
      frameDeltas.push(delta);
      if (frameDeltas.length > 120) {
        frameDeltas.shift();
      }
      frameCounter++;
    }
    lastFrameTime = now;

    if (now - lastReportTime >= 500 && frameDeltas.length > 0) {
      const fps = (frameCounter * 1000) / (now - lastReportTime);
      const sorted = frameDeltas.slice().sort((a, b) => a - b);
      const avg = sorted.reduce((sum, v) => sum + v, 0) / sorted.length;
      const p99 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))];

      statFps.textContent = fps.toFixed(1);
      statAvg.textContent = avg.toFixed(2);
      statP99.textContent = p99.toFixed(2);

      const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
      statHeap.textContent = mem ? (mem.usedJSHeapSize / (1024 * 1024)).toFixed(1) : "N/A";

      frameCounter = 0;
      lastReportTime = now;
    }

    monitorRafId = requestAnimationFrame(tick);
  };

  monitorRafId = requestAnimationFrame(tick);
}

function mountCurrent(): void {
  stopMonitor();
  if (activeUnmount) {
    activeUnmount();
    activeUnmount = null;
  }
  stage.innerHTML = "";

  statFps.textContent = "--";
  statAvg.textContent = "--";
  statP99.textContent = "--";

  const items = generateParticles(currentCount);

  const t0 = performance.now();
  if (currentFw === "react") {
    activeUnmount = mountReact(stage, items);
  } else if (currentFw === "solid") {
    activeUnmount = mountSolid(stage, items);
  } else {
    activeUnmount = mountLevia(stage, items);
  }
  const mountMs = performance.now() - t0;
  statMount.textContent = mountMs.toFixed(2);

  startMonitor();
}

function bindGroup(groupId: string, attr: string, onSelect: (val: string) => void): void {
  const group = document.getElementById(groupId)!;
  group.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest("button");
    if (!btn) return;
    const val = btn.getAttribute(attr);
    if (!val) return;
    for (const b of group.querySelectorAll("button")) {
      b.classList.toggle("active", b === btn);
    }
    onSelect(val);
    mountCurrent();
  });
}

bindGroup("fw-group", "data-fw", (v) => {
  currentFw = v as Framework;
});
bindGroup("count-group", "data-count", (v) => {
  currentCount = Number(v);
});

mountCurrent();
