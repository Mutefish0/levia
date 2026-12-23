import { sky } from "./sky.ts";

const root = document.getElementById("root")!;
const fps = document.getElementById("fps")!;
const buttons = document.querySelectorAll<HTMLButtonElement>("[data-fw]");
const status = document.getElementById("status")!;
const load = {
  levia: () => import("./levia/App.tsx"),
  solid: () => import("./solid/App.tsx"),
  react: () => import("./react/App.tsx"),
};

let dispose: (() => void) | undefined;
let monitorId = 0;

buttons.forEach((button) => {
  button.onclick = () => selectFramework(button);
});
void selectFramework(buttons[0]);

async function selectFramework(button: HTMLButtonElement) {
  if (dispose && button.getAttribute("aria-pressed") === "true") return;
  buttons.forEach((b) => (b.disabled = true));
  status.textContent = `Loading ${button.textContent?.trim()}…`;
  try {
    cancelAnimationFrame(monitorId);
    dispose?.();
    dispose = undefined;
    sky.reset();
    fps.textContent = "—";
    buttons.forEach((b) =>
      b.setAttribute("aria-pressed", String(b === button)),
    );
    const app = await load[button.dataset.fw as keyof typeof load]();
    dispose = app.mount(root);
    status.textContent = "";
    monitor();
  } catch (error) {
    button.setAttribute("aria-pressed", "false");
    status.textContent = `${button.textContent} failed to load. ${String(error)}`;
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}

function monitor() {
  let start = performance.now();
  let startFrame = sky.frames;
  function frame(now: number) {
    if (now - start >= 500) {
      fps.textContent = (
        (1000 * (sky.frames - startFrame)) /
        (now - start)
      ).toFixed(1);
      startFrame = sky.frames;
      start = now;
    }
    monitorId = requestAnimationFrame(frame);
  }
  monitorId = requestAnimationFrame(frame);
}
