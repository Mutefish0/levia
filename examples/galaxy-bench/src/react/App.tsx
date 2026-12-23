/** @jsxImportSource react */
import {
  createContext,
  useContext,
  useState,
  useRef,
  useMemo,
  useEffect,
} from "react";
import { createRoot } from "react-dom/client";
import { sky, nextOrbit } from "../sky.ts";

const TickContext = createContext(0);
const DrawContext = createContext(sky);
type Props = { value: number };

function Layer1(props: Props) {
  const tick = useContext(TickContext);
  const [local, setLocal] = useState(0);
  useEffect(() => {
    if (tick > 0) setLocal((n) => n + 1);
  }, [tick]);
  const value = useMemo(() => props.value + local, [props.value, local]);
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
  const tick = useContext(TickContext);
  const [local, setLocal] = useState(0);
  useEffect(() => {
    if (tick > 0) setLocal((n) => n + 1);
  }, [tick]);
  const value = useMemo(() => props.value + local, [props.value, local]);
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
  const tick = useContext(TickContext);
  const [local, setLocal] = useState(0);
  useEffect(() => {
    if (tick > 0) setLocal((n) => n + 1);
  }, [tick]);
  const value = useMemo(() => props.value + local, [props.value, local]);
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
  const tick = useContext(TickContext);
  const [local, setLocal] = useState(0);
  useEffect(() => {
    if (tick > 0) setLocal((n) => n + 1);
  }, [tick]);
  const value = useMemo(() => props.value + local, [props.value, local]);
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
  const tick = useContext(TickContext);
  const [local, setLocal] = useState(0);
  useEffect(() => {
    if (tick > 0) setLocal((n) => n + 1);
  }, [tick]);
  const value = useMemo(() => props.value + local, [props.value, local]);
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
  const tick = useContext(TickContext);
  const [local, setLocal] = useState(0);
  useEffect(() => {
    if (tick > 0) setLocal((n) => n + 1);
  }, [tick]);
  const value = useMemo(() => props.value + local, [props.value, local]);
  const view = useContext(DrawContext);
  const orbit = useRef<ReturnType<typeof nextOrbit> | null>(null);
  useEffect(() => {
    const star = (orbit.current ??= nextOrbit());
    const angle = star.phase + value * star.speed;
    const x = Math.cos(angle) * star.radius;
    const y = Math.sin(angle) * star.radius;
    view.draw(star, x, y, value);
  }, [value, view]);
  return null;
}

function App() {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let id = requestAnimationFrame(frame);
    function frame() {
      if (sky.begin()) {
        setTick((n) => n + 1);
      }
      id = requestAnimationFrame(frame);
    }
    return () => cancelAnimationFrame(id);
  }, []);

  return (
    <TickContext.Provider value={tick}>
      <DrawContext.Provider value={sky}>
        <Layer1 value={tick} />
      </DrawContext.Provider>
    </TickContext.Provider>
  );
}

export function mount(root: HTMLElement) {
  const app = createRoot(root);
  app.render(<App />);
  return () => app.unmount();
}
