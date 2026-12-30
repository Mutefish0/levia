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
  const orbit: { current: ReturnType<typeof nextOrbit> | null } = {
    current: null,
  };
  useEffect(() => {
    const star = (orbit.current ??= nextOrbit());
    const angle = star.phase + value * star.speed;
    const x = Math.cos(angle) * star.radius;
    const y = Math.sin(angle) * star.radius;
    view.draw(star, x, y, value);
  }, [value]);
  return <></>;
}

function App() {
  const [tick, setTick] = useState<number>(0);
  useResource(
    () => {
      const state = { id: 0 };
      const frame = () => {
        if (sky.begin()) {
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
