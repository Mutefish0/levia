import { interruptSample, recordFrame } from "./results.ts";

const branches = 6;
const levels = 6;
export const leafCount = branches ** (levels - 1);
const starsPerArm = leafCount / branches;

// Static leaves claim one orbit each when mounted.
let nextStar = 0;
export function nextOrbit() {
  const index = nextStar++;
  const arm = Math.floor(index / starsPerArm);
  const distance = ((index % starsPerArm) + 1) / starsPerArm;
  const noise = Math.sin(index * 124.7 + 13) * 43758.5453;
  const scatter = noise - Math.floor(noise);
  const radius = 9 + 455 * distance + 18 * scatter;
  // Vary brightness independently of position across each spiral arm.
  const light = ((index * 2654435761) >>> 0) / 2 ** 32;
  const bright = light > 0.94;
  return {
    lastValue: 0,
    radius,
    phase:
      (arm * 2 * Math.PI) / branches +
      distance * 4.8 +
      (scatter - 0.5) * (0.26 + 0.7 * (1 - distance)),
    speed: 0.00036 + 0.00045 / (1 + distance * 4),
    color: bright ? arm + branches : arm,
    size: bright ? 10 + 5 * scatter : 3.2 + 3.6 * light ** 2,
  };
}

const canvas = document.querySelector("canvas")!;
const screen = canvas.getContext("2d")!;
// Keep the previous frame visible while React commits the next one.
const buffer = document.createElement("canvas");
const ctx = buffer.getContext("2d")!;
const sprites = document.createElement("canvas");
// Bake both star styles once. Each visible star still takes one drawImage.
const tile = 64;
sprites.width = 2 * branches * tile;
sprites.height = tile;
const atlas = sprites.getContext("2d")!;
const colors = [
  "#63e8ff",
  "#98aaff",
  "#e4a1ff",
  "#ffb887",
  "#ffe293",
  "#55fed7",
];
for (let i = 0; i < 2 * branches; i++) {
  const color = colors[i % branches];
  const bright = i >= branches;
  const x = (i + 0.5) * tile;
  const glow = atlas.createRadialGradient(x, 32, 0, x, 32, 32);
  glow.addColorStop(0, "#fff");
  glow.addColorStop(bright ? 0.08 : 0.14, "#f5fbff");
  glow.addColorStop(bright ? 0.16 : 0.26, color);
  glow.addColorStop(0.4, color + "60");
  glow.addColorStop(0.7, color + "18");
  glow.addColorStop(1, color + "00");
  atlas.fillStyle = glow;
  atlas.fillRect(i * tile, 0, tile, tile);
  if (bright) {
    atlas.fillStyle = "#ffffffbc";
    atlas.beginPath();
    atlas.moveTo(x, 1);
    atlas.lineTo(x + 2, 30);
    atlas.lineTo(x + 26, 32);
    atlas.lineTo(x + 2, 34);
    atlas.lineTo(x, 63);
    atlas.lineTo(x - 2, 34);
    atlas.lineTo(x - 26, 32);
    atlas.lineTo(x - 2, 30);
    atlas.fill();
  }
}

const initialZoom = 1.2;
const camera = { x: 0, y: 0, zoom: initialZoom };
let width = 1,
  height = 1,
  ratio = 1;
function cameraScale() {
  return (Math.min(width, height) / 1000) * camera.zoom;
}
let busy = false;
let expectedValue = 0;
let visited = 0;
let updateStart: number | undefined;
export const sky = {
  paused: false,
  pause(paused: boolean) {
    this.paused = paused;
    updateStart = undefined;
    interruptSample();
  },
  left: 0,
  top: 0,
  right: 0,
  bottom: 0,
  begin() {
    if (busy || this.paused) return false;
    busy = true;
    // Each accepted tick increments the root input and one local per level.
    expectedValue += 1 + levels;
    visited = 0;
    const w = Math.round(width * ratio),
      h = Math.round(height * ratio);
    if (buffer.width !== w || buffer.height !== h) {
      buffer.width = w;
      buffer.height = h;
    }
    const scale = cameraScale();
    this.left = camera.x - width / scale / 2;
    this.right = camera.x + width / scale / 2;
    this.top = camera.y - height / scale / 2;
    this.bottom = camera.y + height / scale / 2;
    ctx.resetTransform();
    ctx.clearRect(0, 0, w, h);
    ctx.setTransform(
      scale * ratio,
      0,
      0,
      scale * ratio,
      -this.left * scale * ratio,
      -this.top * scale * ratio,
    );
    ctx.globalCompositeOperation = "lighter";
    updateStart = performance.now();
    return true;
  },
  draw(
    star: ReturnType<typeof nextOrbit>,
    x: number,
    y: number,
    value: number,
  ) {
    // Ignore partial cascades and repeated effects for the same star.
    if (!busy || value !== expectedValue || star.lastValue === value) return;
    star.lastValue = value;
    const size = star.size * (1 + 0.24 * Math.sin(value * 0.012 + star.phase));
    if (
      x + size >= this.left &&
      x - size <= this.right &&
      y + size >= this.top &&
      y - size <= this.bottom
    ) {
      ctx.drawImage(
        sprites,
        star.color * tile,
        0,
        tile,
        tile,
        x - size,
        y - size,
        size * 2,
        size * 2,
      );
    }
    finishLeaf();
  },
  reset() {
    nextStar = 0;
    expectedValue = 0;
    busy = false;
    updateStart = undefined;
    screen.clearRect(0, 0, canvas.width, canvas.height);
  },
};

function finishLeaf() {
  if (++visited !== leafCount) return;
  // Includes leaf draw calls and scheduling delays, excludes the final blit.
  if (updateStart !== undefined) recordFrame(updateStart, performance.now());
  if (canvas.width !== buffer.width || canvas.height !== buffer.height) {
    canvas.width = buffer.width;
    canvas.height = buffer.height;
  }
  screen.globalCompositeOperation = "copy";
  screen.drawImage(buffer, 0, 0);
  busy = false;
}

const zoomLabel = document.getElementById("zoom")!;
zoomLabel.textContent = initialZoom.toFixed(1) + "×";
function zoom(factor: number, x = 0, y = 0) {
  const next = Math.max(1, Math.min(16, camera.zoom * factor));
  const shift = (1 - camera.zoom / next) / cameraScale();
  camera.x += x * shift;
  camera.y += y * shift;
  camera.zoom = next;
  zoomLabel.textContent = next.toFixed(1) + "×";
}

new ResizeObserver(([entry]) => {
  width = Math.max(1, entry.contentRect.width);
  height = Math.max(1, entry.contentRect.height);
  ratio = Math.min(devicePixelRatio, 2);
}).observe(canvas);

canvas.onwheel = (e) => {
  e.preventDefault();
  zoom(
    Math.exp(-e.deltaY * 0.0015),
    e.offsetX - width / 2,
    e.offsetY - height / 2,
  );
};
const pointers = new Map<number, PointerEvent>();
canvas.onpointerdown = (e) => {
  if (pointers.size >= 2) return;
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, e);
};
canvas.onpointermove = (e) => {
  const previous = pointers.get(e.pointerId);
  if (!previous) return;
  pointers.set(e.pointerId, e);

  // With two fingers, each pointer moves the midpoint by half its delta.
  const scale = cameraScale() * pointers.size;
  camera.x -= (e.clientX - previous.clientX) / scale;
  camera.y -= (e.clientY - previous.clientY) / scale;
  if (pointers.size !== 2) return;

  const [a, b] = pointers.values();
  const other = a === e ? b : a;
  const before = Math.hypot(
    previous.clientX - other.clientX,
    previous.clientY - other.clientY,
  );
  const after = Math.hypot(
    e.clientX - other.clientX,
    e.clientY - other.clientY,
  );
  if (before > 0 && after > 0) {
    zoom(
      after / before,
      (a.clientX + b.clientX - width) / 2,
      (a.clientY + b.clientY - height) / 2,
    );
  }
};
function releasePointer(e: PointerEvent) {
  pointers.delete(e.pointerId);
}
canvas.onpointerup =
  canvas.onpointercancel =
  canvas.onlostpointercapture =
    releasePointer;

document.getElementById("plus")!.onclick = () => zoom(1.5);
document.getElementById("minus")!.onclick = () => zoom(1 / 1.5);
document.getElementById("home")!.onclick = () => {
  camera.x = camera.y = 0;
  zoom(initialZoom / camera.zoom);
};
