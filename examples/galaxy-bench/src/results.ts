function totals() {
  return { frames: 0, updateMs: 0, intervals: 0, elapsedMs: 0 };
}

const samples = { solid: totals(), react: totals(), levia: totals() };
export type Framework = keyof typeof samples;
let active = samples.solid;
let lastEnd: number | undefined;
const fps = document.getElementById("fps")!;
let windowStart: number | undefined;
let windowFrames = 0;

export function selectSamples(framework: Framework) {
  active = samples[framework];
  interruptSample();
  fps.textContent = "—";
}

export function interruptSample() {
  lastEnd = windowStart = undefined;
  windowFrames = 0;
}

// Only consecutive completions in the same run form a frame interval.
export function recordFrame(start: number, end: number) {
  active.frames++;
  active.updateMs += end - start;
  if (lastEnd !== undefined) {
    active.intervals++;
    active.elapsedMs += end - lastEnd;
  }
  lastEnd = end;

  if (windowStart === undefined) {
    windowStart = end;
  } else {
    windowFrames++;
    if (end - windowStart >= 500) {
      fps.textContent = ((1000 * windowFrames) / (end - windowStart)).toFixed(
        1,
      );
      windowStart = end;
      windowFrames = 0;
    }
  }
}

function averages(sample: ReturnType<typeof totals>) {
  return {
    fps:
      sample.elapsedMs > 0 ? (1000 * sample.intervals) / sample.elapsedMs : 0,
    ms: sample.frames ? sample.updateMs / sample.frames : 0,
  };
}

const frameworks = [
  ["react", "React 19"],
  ["solid", "Solid.js"],
  ["levia", "Levia"],
] as const;

function renderChart(id: string, metric: "fps" | "ms") {
  const plot = document.getElementById(id)!;
  const baseline = averages(samples.react)[metric];
  const rows = frameworks.map(([engine, name]) => {
    const value = averages(samples[engine])[metric];
    const available = metric === "fps" ? value > 0 : samples[engine].frames > 0;
    return { engine, name, value, available };
  });
  rows.sort((a, b) => {
    if (a.available !== b.available) return a.available ? -1 : 1;
    return metric === "fps" ? b.value - a.value : a.value - b.value;
  });
  const range = Math.max(...rows.map((row) => row.value)) || 1;
  const unit = metric === "fps" ? " FPS" : " ms";
  plot.replaceChildren();
  for (const { engine, name, value, available } of rows) {
    const row = document.createElement("div");
    row.className = "series";
    row.dataset.engine = engine;
    row.style.setProperty("--fill", (value / range) * 100 + "%");
    const title = document.createElement("span");
    title.textContent = name;
    const label = document.createElement("span");
    label.className = "measurement";
    label.textContent = available
      ? value.toFixed(metric === "fps" ? 1 : 2) + unit
      : "--";
    if (available) {
      const ratio = metric === "fps" ? value / baseline : baseline / value;
      const factor = document.createElement("b");
      factor.textContent =
        ratio > 0 && Number.isFinite(ratio)
          ? (ratio === 1 ? "1" : ratio.toFixed(2)) + "×"
          : "--";
      label.append(factor);
    }
    row.append(title, label);
    plot.append(row);
  }
}

function appleChip() {
  const gl = document.createElement("canvas").getContext("webgl");
  if (!gl) return;
  try {
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    if (!info) return;
    const renderer: string = gl.getParameter(info.UNMASKED_RENDERER_WEBGL);
    return renderer?.match(/\bApple M\d+(?: (?:Pro|Max|Ultra))?\b/i)?.[0];
  } finally {
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}

type BrowserDetails = {
  architecture?: string;
  fullVersionList?: { brand: string; version: string }[];
};

async function showEnvironment(target: HTMLElement) {
  const ua = navigator.userAgent;
  const browsers = [
    ["Edge", /Edg(?:A|iOS)?\/([\d.]+)/],
    ["Opera", /OPR\/([\d.]+)/],
    ["Firefox", /(?:Firefox|FxiOS)\/([\d.]+)/],
    ["Chrome", /(?:Chrome|CriOS)\/([\d.]+)/],
    ["Safari", /Version\/([\d.]+).*Safari/],
  ] as const;
  const [name, pattern] = browsers.find(([, re]) => re.test(ua)) ?? [];
  const version = pattern && ua.match(pattern)?.[1]?.replace(/\.0\.0\.0$/, "");
  const browser = name && version ? name + " " + version : "";
  target.textContent = browser;

  const { userAgentData } = navigator as Navigator & {
    userAgentData?: {
      getHighEntropyValues(keys: string[]): Promise<BrowserDetails>;
    };
  };
  const details = await userAgentData
    ?.getHighEntropyValues?.(["architecture", "fullVersionList"])
    .catch(() => undefined);
  const full = details?.fullVersionList?.find(
    ({ brand }) =>
      brand === name ||
      brand === "Google " + name ||
      brand === "Microsoft " + name,
  );
  const parts: string[] = [];
  if (/Macintosh/.test(ua)) {
    const chip = appleChip();
    if (chip) parts.push(chip);
    else if (details?.architecture === "arm") parts.push("Apple Silicon");
  }
  parts.push(full ? name + " " + full.version : browser);
  target.textContent = parts.filter(Boolean).join(" · ");
}

export function renderResults() {
  const environment = document.getElementById("environment")!;
  if (!environment.textContent) void showEnvironment(environment);
  renderChart("fps-chart", "fps");
  renderChart("time-chart", "ms");
}
