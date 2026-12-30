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
  const orbit: { current: ReturnType<typeof nextOrbit> | null } = {
    current: null,
  };
  createEffect(() => {
    const v = value();
    const star = (orbit.current ??= nextOrbit());
    const angle = star.phase + v * star.speed;
    const x = Math.cos(angle) * star.radius;
    const y = Math.sin(angle) * star.radius;
    view.draw(star, x, y, v);
  });
  return null;
}

function App() {
  const [tick, setTick] = createSignal(0);
  let id = requestAnimationFrame(frame);
  function frame() {
    if (sky.begin()) {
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
