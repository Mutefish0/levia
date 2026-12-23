/** @jsxImportSource @levia/dom */
import { render } from "@levia/dom";
import {
  createContext,
  useContext,
  useState,
  useEffect,
  useMemo,
  useResource,
  type Reactive,
} from "levia-js";
import { sky, nextOrbit } from "../sky.ts";

const TickContext = createContext<{ tick: Reactive<number> }>();
const DrawContext = createContext<{
  view: typeof sky;
}>();
type Props = { value: Reactive<number> };

function Layer1(props: Props) {
  const { tick } = useContext(TickContext);
  const [local, setLocal] = useState<number>(0);
  useEffect(() => {
    if (tick > 0) setLocal(local + 1);
  }, [tick]);
  const value = useMemo<number>(() => props.value + local);
  return (
    <>
      <Layer2 value={value} />
      <Layer2 value={value} />
      <Layer2 value={value} />
      <Layer2 value={value} />
      <Layer2 value={value} />
      <Layer2 value={value} />
    </>
  );
}

function Layer2(props: Props) {
  const { tick } = useContext(TickContext);
  const [local, setLocal] = useState<number>(0);
  useEffect(() => {
    if (tick > 0) setLocal(local + 1);
  }, [tick]);
  const value = useMemo<number>(() => props.value + local);
  return (
    <>
      <Layer3 value={value} />
      <Layer3 value={value} />
      <Layer3 value={value} />
      <Layer3 value={value} />
      <Layer3 value={value} />
      <Layer3 value={value} />
    </>
  );
}

function Layer3(props: Props) {
  const { tick } = useContext(TickContext);
  const [local, setLocal] = useState<number>(0);
  useEffect(() => {
    if (tick > 0) setLocal(local + 1);
  }, [tick]);
  const value = useMemo<number>(() => props.value + local);
  return (
    <>
      <Layer4 value={value} />
      <Layer4 value={value} />
      <Layer4 value={value} />
      <Layer4 value={value} />
      <Layer4 value={value} />
      <Layer4 value={value} />
    </>
  );
}

function Layer4(props: Props) {
  const { tick } = useContext(TickContext);
  const [local, setLocal] = useState<number>(0);
  useEffect(() => {
    if (tick > 0) setLocal(local + 1);
  }, [tick]);
  const value = useMemo<number>(() => props.value + local);
  return (
    <>
      <Layer5 value={value} />
      <Layer5 value={value} />
      <Layer5 value={value} />
      <Layer5 value={value} />
      <Layer5 value={value} />
      <Layer5 value={value} />
    </>
  );
}

function Layer5(props: Props) {
  const { tick } = useContext(TickContext);
  const [local, setLocal] = useState<number>(0);
  useEffect(() => {
    if (tick > 0) setLocal(local + 1);
  }, [tick]);
  const value = useMemo<number>(() => props.value + local);
  return (
    <>
      <Layer6 value={value} />
      <Layer6 value={value} />
      <Layer6 value={value} />
      <Layer6 value={value} />
      <Layer6 value={value} />
      <Layer6 value={value} />
    </>
  );
}

function Layer6(props: Props) {
  const { tick } = useContext(TickContext);
  const [local, setLocal] = useState<number>(0);
  useEffect(() => {
    if (tick > 0) setLocal(local + 1);
  }, [tick]);
  const value = useMemo<number>(() => props.value + local);
  const { view } = useContext(DrawContext);
  const star = useResource(
    () => nextOrbit(),
    () => {},
  );
  const angle = useMemo<number>(() => star.phase + value * star.speed);
  const x = useMemo<number>(() => Math.cos(angle) * star.radius);
  const y = useMemo<number>(() => Math.sin(angle) * star.radius);
  useEffect(() => {
    // Wait for all six local increments and the root input to settle.
    if (!view.busy || value !== tick * 7) return;
    const size = star.size * (1 + 0.24 * Math.sin(value * 0.012 + star.phase));
    if (
      x + size >= view.left &&
      x - size <= view.right &&
      y + size >= view.top &&
      y - size <= view.bottom
    ) {
      view.draw(x, y, size, star.color);
    }
    view.finishLeaf();
  }, [value]);
  return <></>;
}

function App() {
  const [tick, setTick] = useState<number>(0);
  useResource(
    () => {
      const state = { id: 0 };
      const frame = () => {
        if (!sky.busy) {
          sky.begin();
          setTick(tick + 1);
        }
        state.id = requestAnimationFrame(frame);
      };
      state.id = requestAnimationFrame(frame);
      return state;
    },
    (state) => cancelAnimationFrame(state.id),
  );

  return (
    <TickContext.Provider tick={tick}>
      <DrawContext.Provider view={sky}>
        <Layer1 value={tick} />
      </DrawContext.Provider>
    </TickContext.Provider>
  );
}

export function mount(root: HTMLElement) {
  return render(() => App(), root);
}
