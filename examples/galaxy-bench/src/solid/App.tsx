/** @jsxImportSource solid-js */
import {
  createContext,
  useContext,
  createSignal,
  createMemo,
  createEffect,
  onCleanup,
} from "solid-js";
import { render } from "solid-js/web";
import { sky, nextOrbit } from "../sky.ts";

const TickContext = createContext<() => number>(() => 0);
const DrawContext = createContext(sky);
type Props = { value: number };

function Layer1(props: Props) {
  const tick = useContext(TickContext);
  const [local, setLocal] = createSignal(0);
  createEffect(() => {
    if (tick() > 0) setLocal((n) => n + 1);
  });
  const value = createMemo(() => props.value + local());
  return (
    <>
      <Layer2 value={value()} />
      <Layer2 value={value()} />
      <Layer2 value={value()} />
      <Layer2 value={value()} />
      <Layer2 value={value()} />
      <Layer2 value={value()} />
    </>
  );
}

function Layer2(props: Props) {
  const tick = useContext(TickContext);
  const [local, setLocal] = createSignal(0);
  createEffect(() => {
    if (tick() > 0) setLocal((n) => n + 1);
  });
  const value = createMemo(() => props.value + local());
  return (
    <>
      <Layer3 value={value()} />
      <Layer3 value={value()} />
      <Layer3 value={value()} />
      <Layer3 value={value()} />
      <Layer3 value={value()} />
      <Layer3 value={value()} />
    </>
  );
}

function Layer3(props: Props) {
  const tick = useContext(TickContext);
  const [local, setLocal] = createSignal(0);
  createEffect(() => {
    if (tick() > 0) setLocal((n) => n + 1);
  });
  const value = createMemo(() => props.value + local());
  return (
    <>
      <Layer4 value={value()} />
      <Layer4 value={value()} />
      <Layer4 value={value()} />
      <Layer4 value={value()} />
      <Layer4 value={value()} />
      <Layer4 value={value()} />
    </>
  );
}

function Layer4(props: Props) {
  const tick = useContext(TickContext);
  const [local, setLocal] = createSignal(0);
  createEffect(() => {
    if (tick() > 0) setLocal((n) => n + 1);
  });
  const value = createMemo(() => props.value + local());
  return (
    <>
      <Layer5 value={value()} />
      <Layer5 value={value()} />
      <Layer5 value={value()} />
      <Layer5 value={value()} />
      <Layer5 value={value()} />
      <Layer5 value={value()} />
    </>
  );
}

function Layer5(props: Props) {
  const tick = useContext(TickContext);
  const [local, setLocal] = createSignal(0);
  createEffect(() => {
    if (tick() > 0) setLocal((n) => n + 1);
  });
  const value = createMemo(() => props.value + local());
  return (
    <>
      <Layer6 value={value()} />
      <Layer6 value={value()} />
      <Layer6 value={value()} />
      <Layer6 value={value()} />
      <Layer6 value={value()} />
      <Layer6 value={value()} />
    </>
  );
}

function Layer6(props: Props) {
  const tick = useContext(TickContext);
  const [local, setLocal] = createSignal(0);
  createEffect(() => {
    if (tick() > 0) setLocal((n) => n + 1);
  });
  const value = createMemo(() => props.value + local());
  const view = useContext(DrawContext);
  const star = nextOrbit();
  const angle = createMemo(() => star.phase + value() * star.speed);
  const positionX = createMemo(() => Math.cos(angle()) * star.radius);
  const positionY = createMemo(() => Math.sin(angle()) * star.radius);
  createEffect(() => {
    const x = positionX(),
      y = positionY();
    // Wait for all six local increments and the root input to settle.
    if (!view.busy || value() !== tick() * 7) return;
    const size =
      star.size * (1 + 0.24 * Math.sin(value() * 0.012 + star.phase));
    if (
      x + size >= view.left &&
      x - size <= view.right &&
      y + size >= view.top &&
      y - size <= view.bottom
    ) {
      view.draw(x, y, size, star.color);
    }
    view.finishLeaf();
  });
  return null;
}

function App() {
  const [tick, setTick] = createSignal(0);
  let id = requestAnimationFrame(frame);
  function frame() {
    if (!sky.busy) {
      sky.begin();
      setTick((n) => n + 1);
    }
    id = requestAnimationFrame(frame);
  }
  onCleanup(() => cancelAnimationFrame(id));

  return (
    <TickContext.Provider value={tick}>
      <DrawContext.Provider value={sky}>
        <Layer1 value={tick()} />
      </DrawContext.Provider>
    </TickContext.Provider>
  );
}

export function mount(root: HTMLElement) {
  return render(App, root);
}
