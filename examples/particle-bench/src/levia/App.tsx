/** @jsxImportSource @levia/dom */
import { render } from "@levia/dom";
import {
  createContext,
  List,
  useContext,
  useEffect,
  useList,
  useMemo,
  useResource,
  useState,
  type Reactive,
} from "levia-js";
import {
  BASE_STRENGTH,
  BOOST_STRENGTH,
  BOUNCE,
  DAMPING,
  generateParticles,
  SOFTENING_SQ,
  STAGE_H,
  STAGE_MAX_X,
  STAGE_MAX_Y,
  STAGE_W,
  type SwarmConfig,
  type SwarmMode,
} from "../types.ts";

type ParticleItem = {
  x: number;
  y: number;
  vx: number;
  vy: number;
  hue: number;
};

function makeListItems(count: number, startId = 0): ParticleItem[] {
  return generateParticles(count, startId).map((it) => ({
    x: it.x,
    y: it.y,
    vx: it.vx,
    vy: it.vy,
    hue: it.hue | 0,
  }));
}

const TickCtx = createContext<{
  tick: Reactive<number>;
}>();

const PointerCtx = createContext<{
  mx: Reactive<number>;
  my: Reactive<number>;
}>();

const ControlCtx = createContext<{
  mode: Reactive<number>;
  strength: Reactive<number>;
  slowMo: Reactive<number>;
}>();

function CursorGlow() {
  const { mx, my } = useContext(PointerCtx);
  const { strength } = useContext(ControlCtx);
  return (
    <div
      className="cursor-glow"
      transform={`translate(${mx.toFixed(1)}px,${my.toFixed(1)}px) scale(${strength > BASE_STRENGTH ? 1.5 : 1})`}
    />
  );
}

function Particle({
  initX,
  initY,
  initVx,
  initVy,
  hue,
}: {
  initX: number;
  initY: number;
  initVx: number;
  initVy: number;
  hue: number;
}) {
  const { tick } = useContext(TickCtx);
  const { mx, my } = useContext(PointerCtx);
  const { mode, strength, slowMo } = useContext(ControlCtx);

  const [x, setX] = useState<number>(initX);
  const [y, setY] = useState<number>(initY);
  const [vx, setVx] = useState<number>(initVx);
  const [vy, setVy] = useState<number>(initVy);

  // 8-node derived reactive graph per particle
  const dx = useMemo<number>(() => mx - x);
  const dy = useMemo<number>(() => my - y);
  const distSq = useMemo<number>(() => dx * dx + dy * dy + SOFTENING_SQ);
  const invDist = useMemo<number>(() => 1 / Math.sqrt(distSq));
  const speed = useMemo<number>(() => Math.sqrt(vx * vx + vy * vy));
  const opacity = useMemo<number>(() => 0.35 + Math.min(speed * 0.08, 0.65));
  const angle = useMemo<number>(() => Math.atan2(vy, vx));

  useEffect(() => {
    if (tick === 0) return;

    const nx = dx * invDist;
    const ny = dy * invDist;
    const accel = (strength * 140) / distSq;

    let ax = 0;
    let ay = 0;
    if (mode === 0) {
      ax = nx * accel;
      ay = ny * accel;
    } else if (mode === 1) {
      ax = -ny * accel * 1.15 + nx * accel * 0.35;
      ay = nx * accel * 1.15 + ny * accel * 0.35;
    } else {
      ax = -nx * accel * 1.4;
      ay = -ny * accel * 1.4;
    }

    const dt = slowMo === 1 ? 0.2 : 1;
    const damp = slowMo === 1 ? 0.997 : DAMPING;
    let nextVx = (vx + ax * dt) * damp;
    let nextVy = (vy + ay * dt) * damp;
    let nextX = x + nextVx * dt;
    let nextY = y + nextVy * dt;

    if (nextX < 0) {
      nextX = 0;
      nextVx = -nextVx * BOUNCE;
    } else if (nextX > STAGE_MAX_X) {
      nextX = STAGE_MAX_X;
      nextVx = -nextVx * BOUNCE;
    }
    if (nextY < 0) {
      nextY = 0;
      nextVy = -nextVy * BOUNCE;
    } else if (nextY > STAGE_MAX_Y) {
      nextY = STAGE_MAX_Y;
      nextVy = -nextVy * BOUNCE;
    }

    setVx(nextVx);
    setVy(nextVy);
    setX(nextX);
    setY(nextY);
  }, [tick]);

  return (
    <div
      className={`particle c${hue % 6}`}
      transform={`translate(${x.toFixed(1)}px,${y.toFixed(1)}px) rotate(${angle.toFixed(2)}rad)`}
      opacity={opacity}
    />
  );
}

export function LeviaSwarm(props: { config: SwarmConfig }) {
  const [count, setCount] = useState<number>(props.config.count);
  const [tick, setTick] = useState<number>(0);
  const [mx, setMx] = useState<number>(STAGE_W * 0.5);
  const [my, setMy] = useState<number>(STAGE_H * 0.5);
  const [mode, setMode] = useState<number>(props.config.mode);
  const [strength, setStrength] = useState<number>(BASE_STRENGTH);
  const [slowMo, setSlowMo] = useState<number>(0);

  const particles = useList<ParticleItem>(makeListItems(props.config.count));

  function setParticleCount(nextCount: number) {
    const cur = particles.length;
    if (nextCount === cur) return;
    setCount(nextCount);
    props.config.onCountChange(nextCount);
    if (nextCount > cur) {
      const added = makeListItems(nextCount - cur, cur);
      for (let i = 0; i < added.length; i++) {
        particles.add(added[i]);
      }
    } else {
      for (let i = cur - 1; i >= nextCount; i--) {
        const item = particles.at(i);
        if (item) particles.remove(item.id);
      }
    }
  }

  function setFieldMode(nextMode: SwarmMode) {
    setMode(nextMode);
    props.config.onModeChange(nextMode);
  }

  useResource(
    () => {
      const state = { rafId: 0 };
      const frame = () => {
        setTick(tick + 1);
        state.rafId = requestAnimationFrame(frame);
      };
      state.rafId = requestAnimationFrame(frame);
      return state;
    },
    (state) => {
      cancelAnimationFrame(state.rafId);
    },
  );

  useResource(
    () => {
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Tab") {
          e.preventDefault();
          setParticleCount(count === 1000 ? 2000 : 1000);
        } else if (e.key === "1") setFieldMode(1);
        else if (e.key === "2") setFieldMode(0);
        else if (e.key === "3") setFieldMode(2);
        else if (e.key === "Shift") setStrength(BOOST_STRENGTH);
        else if (e.key === "Control") setSlowMo(1);
      };
      const onKeyUp = (e: KeyboardEvent) => {
        if (e.key === "Shift") setStrength(BASE_STRENGTH);
        else if (e.key === "Control") setSlowMo(0);
      };
      const onBlur = () => {
        setStrength(BASE_STRENGTH);
        setSlowMo(0);
      };
      window.addEventListener("keydown", onKeyDown);
      window.addEventListener("keyup", onKeyUp);
      window.addEventListener("blur", onBlur);
      return { onKeyDown, onKeyUp, onBlur };
    },
    (res) => {
      window.removeEventListener("keydown", res.onKeyDown);
      window.removeEventListener("keyup", res.onKeyUp);
      window.removeEventListener("blur", res.onBlur);
    },
  );

  return (
    <div>
      <div className="bar">
        <div className="group">
          <span>Particles <kbd>Tab</kbd>:</span>
          <button className={count === 1000 ? "field-btn active" : "field-btn"} onClick={() => setParticleCount(1000)}>
            1,000
          </button>
          <button className={count === 2000 ? "field-btn active" : "field-btn"} onClick={() => setParticleCount(2000)}>
            2,000
          </button>
        </div>
        <div className="group">
          <span>Field:</span>
          <button
            className={mode === 1 ? "field-btn active" : "field-btn"}
            onClick={() => setFieldMode(1)}
          >
            <kbd>1</kbd> Vortex
          </button>
          <button
            className={mode === 0 ? "field-btn active" : "field-btn"}
            onClick={() => setFieldMode(0)}
          >
            <kbd>2</kbd> Attract
          </button>
          <button
            className={mode === 2 ? "field-btn active" : "field-btn"}
            onClick={() => setFieldMode(2)}
          >
            <kbd>3</kbd> Repel
          </button>
        </div>
        <div className="group">
          <span className={strength > BASE_STRENGTH ? "indicator boost active" : "indicator boost"}>
            <kbd>Shift</kbd> Boost
          </span>
          <span className={slowMo === 1 ? "indicator active" : "indicator"}>
            <kbd>Ctrl</kbd> Slow-Mo
          </span>
        </div>
      </div>

      <div
        className="stage-wrap"
        onPointerMove={(e: PointerEvent) => {
          const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
          setMx(Math.max(0, Math.min(STAGE_W, e.clientX - rect.left)));
          setMy(Math.max(0, Math.min(STAGE_H, e.clientY - rect.top)));
        }}
      >
        <ControlCtx.Provider mode={mode} strength={strength} slowMo={slowMo}>
          <PointerCtx.Provider mx={mx} my={my}>
            <CursorGlow />
            <TickCtx.Provider tick={tick}>
              <List of={particles}>
                {(item) => (
                  <Particle
                    initX={item.x}
                    initY={item.y}
                    initVx={item.vx}
                    initVy={item.vy}
                    hue={item.hue}
                  />
                )}
              </List>
            </TickCtx.Provider>
          </PointerCtx.Provider>
        </ControlCtx.Provider>
      </div>
    </div>
  );
}

export function mountLevia(container: HTMLElement, config: SwarmConfig): () => void {
  const dispose = render(() => LeviaSwarm({ config }), container);
  config.onMounted();
  return dispose;
}
