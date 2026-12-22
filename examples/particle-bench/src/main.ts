import {
  DEFAULT_COUNT,
  type Framework,
  type SwarmConfig,
  type SwarmMode,
} from "./types.ts";
import { mountLevia } from "./levia/App.tsx";
import { mountSolid } from "./solid/App.tsx";
import { mountReact } from "./react/App.tsx";

const appRoot = document.getElementById("app-root")!;
const statFps = document.getElementById("stat-fps")!;
const statAvg = document.getElementById("stat-avg")!;
const statMount = document.getElementById("stat-mount")!;
const sparkCanvas = document.getElementById("sparkline") as HTMLCanvasElement;
const sparkCtx = sparkCanvas.getContext("2d")!;

let currentFw: Framework = "levia";
let savedCount = DEFAULT_COUNT;
let savedMode: SwarmMode = 1;
let activeUnmount: (() => void) | null = null;
let monitorRafId = 0;

// Purely passive frame monitor (never interferes with any framework's scheduler)
const frameDeltas: number[] = [];
const sparkHistory: number[] = [];
let frameCounter = 0;
let lastFrameTime = 0;
let lastReportTime = 0;

function drawSparkline(): void {
  const w = sparkCanvas.width;
  const h = sparkCanvas.height;
  sparkCtx.clearRect(0, 0, w, h);

  // Reference lines at 8.3ms (120fps) and 16.6ms (60fps) on a 35ms scale
  const maxScale = 35;
  sparkCtx.strokeStyle = "rgba(255,255,255,0.08)";
  sparkCtx.lineWidth = 1;
  for (const ref of [8.33, 16.67]) {
    const y = h - (ref / maxScale) * h;
    sparkCtx.beginPath();
    sparkCtx.moveTo(0, y);
    sparkCtx.lineTo(w, y);
    sparkCtx.stroke();
  }

  if (sparkHistory.length < 2) return;
  const color =
    currentFw === "levia"
      ? "#3fb950"
      : currentFw === "solid"
        ? "#58a6ff"
        : "#f78166";
  sparkCtx.strokeStyle = color;
  sparkCtx.lineWidth = 1.5;
  sparkCtx.beginPath();
  for (let i = 0; i < sparkHistory.length; i++) {
    const x = (i / (sparkHistory.length - 1)) * w;
    const clamped = Math.min(sparkHistory[i], maxScale);
    const y = h - (clamped / maxScale) * (h - 4) - 2;
    if (i === 0) sparkCtx.moveTo(x, y);
    else sparkCtx.lineTo(x, y);
  }
  sparkCtx.stroke();
}

function setMetricTone(el: HTMLElement, ms: number): void {
  el.classList.remove("good", "warn", "bad");
  if (ms < 12) el.classList.add("good");
  else if (ms < 20) el.classList.add("warn");
  else el.classList.add("bad");
}

function stopMonitor(): void {
  if (monitorRafId !== 0) {
    cancelAnimationFrame(monitorRafId);
    monitorRafId = 0;
  }
}

function startMonitor(): void {
  stopMonitor();
  frameDeltas.length = 0;
  sparkHistory.length = 0;
  frameCounter = 0;
  lastFrameTime = 0;
  lastReportTime = performance.now();

  const tick = (now: number) => {
    if (lastFrameTime > 0) {
      const delta = now - lastFrameTime;
      frameDeltas.push(delta);
      if (frameDeltas.length > 120) frameDeltas.shift();
      sparkHistory.push(delta);
      if (sparkHistory.length > 110) sparkHistory.shift();
      frameCounter++;
    }
    lastFrameTime = now;
    drawSparkline();

    if (now - lastReportTime >= 400 && frameDeltas.length > 0) {
      const fps = (frameCounter * 1000) / (now - lastReportTime);
      const avg = frameDeltas.reduce((s, v) => s + v, 0) / frameDeltas.length;

      statFps.textContent = fps.toFixed(1);
      statAvg.textContent = avg.toFixed(2);
      setMetricTone(statAvg, avg);

      frameCounter = 0;
      lastReportTime = now;
    }

    monitorRafId = requestAnimationFrame(tick);
  };

  monitorRafId = requestAnimationFrame(tick);
}

function mountEngine(): void {
  stopMonitor();
  if (activeUnmount) {
    activeUnmount();
    activeUnmount = null;
  }
  appRoot.innerHTML = "";

  statFps.textContent = "--";
  statAvg.textContent = "--";
  statMount.textContent = "--";

  const t0 = performance.now();
  let mountReported = false;
  const config: SwarmConfig = {
    count: savedCount,
    mode: savedMode,
    onCountChange(c) {
      savedCount = c;
    },
    onModeChange(m) {
      savedMode = m;
    },
    onMounted() {
      if (mountReported) return;
      mountReported = true;
      statMount.textContent = (performance.now() - t0).toFixed(2);
    },
  };

  if (currentFw === "react") {
    activeUnmount = mountReact(appRoot, config);
  } else if (currentFw === "solid") {
    activeUnmount = mountSolid(appRoot, config);
  } else {
    activeUnmount = mountLevia(appRoot, config);
  }

  startMonitor();
}

const fwGroup = document.getElementById("fw-group")!;
fwGroup.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest("button");
  if (!btn) return;
  const fw = btn.getAttribute("data-fw") as Framework | null;
  if (!fw || fw === currentFw) return;
  for (const b of fwGroup.querySelectorAll("button")) {
    b.classList.toggle("active", b === btn);
  }
  currentFw = fw;
  mountEngine();
});

mountEngine();
