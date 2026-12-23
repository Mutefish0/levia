import { selectSamples, renderResults, type Framework } from "./results.ts";
import { sky } from "./sky.ts";

const root = document.getElementById("root")!;
const results = document.querySelector<HTMLDialogElement>("#results")!;
const showResults = document.querySelector<HTMLButtonElement>("#show-results")!;
const buttons = document.querySelectorAll<HTMLButtonElement>("[data-fw]");
const status = document.getElementById("status")!;
const load = {
  levia: () => import("./levia/App.tsx"),
  solid: () => import("./solid/App.tsx"),
  react: () => import("./react/App.tsx"),
};

let dispose: (() => void) | undefined;

function syncSampling() {
  sky.pause(document.hidden || results.open);
}

showResults.onclick = () => {
  results.showModal();
  syncSampling();
  renderResults();
};
results.onclose = syncSampling;
document.addEventListener("visibilitychange", syncSampling);
syncSampling();

buttons.forEach((button) => {
  button.onclick = () => selectFramework(button);
});
void selectFramework(buttons[0]);

async function selectFramework(button: HTMLButtonElement) {
  if (dispose && button.getAttribute("aria-pressed") === "true") return;
  buttons.forEach((b) => (b.disabled = true));
  status.textContent = `Loading ${button.textContent?.trim()}…`;
  try {
    showResults.disabled = true;
    dispose?.();
    dispose = undefined;
    sky.reset();
    buttons.forEach((b) =>
      b.setAttribute("aria-pressed", String(b === button)),
    );
    const framework = button.dataset.fw as Framework;
    const app = await load[framework]();
    selectSamples(framework);
    dispose = app.mount(root);
    status.textContent = "";
  } catch (error) {
    button.setAttribute("aria-pressed", "false");
    status.textContent = `${button.textContent} failed to load. ${String(error)}`;
  } finally {
    showResults.disabled = false;
    buttons.forEach((b) => (b.disabled = false));
  }
}
