/** @jsxImportSource react */
import { createRoot } from "react-dom/client";
import React, {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
} from "react";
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
  type ParticleInit,
  type SwarmConfig,
  type SwarmMode,
} from "../types.ts";

const TickCtx = createContext<number>(0);

const PointerCtx = createContext<{ mx: number; my: number }>({
  mx: STAGE_W * 0.5,
  my: STAGE_H * 0.5,
});

const ControlCtx = createContext<{
  mode: number;
  strength: number;
  slowMo: number;
}>({
  mode: 1,
  strength: BASE_STRENGTH,
  slowMo: 0,
});

function CursorGlow() {
  const pointer = useContext(PointerCtx);
  const control = useContext(ControlCtx);
  return (
    <div
      className="cursor-glow"
      style={{
        transform: `translate(${pointer.mx.toFixed(1)}px,${pointer.my.toFixed(1)}px) scale(${control.strength > BASE_STRENGTH ? 1.5 : 1})`,
      }}
    />
  );
}

// Compiled with React 19 + babel-plugin-react-compiler (automatic memoization)
function Particle({ init }: { init: ParticleInit }) {
  const tick = useContext(TickCtx);
  const pointer = useContext(PointerCtx);
  const control = useContext(ControlCtx);
  const hue = init.hue | 0;

  const [x, setX] = useState(init.x);
  const [y, setY] = useState(init.y);
  const [vx, setVx] = useState(init.vx);
  const [vy, setVy] = useState(init.vy);

  // Identical 8-node derived computation per particle (auto-memoized by React Compiler)
  const dx = pointer.mx - x;
  const dy = pointer.my - y;
  const distSq = dx * dx + dy * dy + SOFTENING_SQ;
  const invDist = 1 / Math.sqrt(distSq);
  const speed = Math.sqrt(vx * vx + vy * vy);
  const opacity = 0.35 + Math.min(speed * 0.08, 0.65);
  const angle = Math.atan2(vy, vx);

  useEffect(() => {
    if (tick === 0) return;

    const nx = dx * invDist;
    const ny = dy * invDist;
    const accel = (control.strength * 140) / distSq;

    let ax = 0;
    let ay = 0;
    if (control.mode === 0) {
      ax = nx * accel;
      ay = ny * accel;
    } else if (control.mode === 1) {
      ax = -ny * accel * 1.15 + nx * accel * 0.35;
      ay = nx * accel * 1.15 + ny * accel * 0.35;
    } else {
      ax = -nx * accel * 1.4;
      ay = -ny * accel * 1.4;
    }

    const isSlow = control.slowMo === 1;
    const dt = isSlow ? 0.2 : 1;
    const damp = isSlow ? 0.997 : DAMPING;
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
      style={{
        transform: `translate(${x.toFixed(1)}px,${y.toFixed(1)}px) rotate(${angle.toFixed(2)}rad)`,
        opacity,
      }}
    />
  );
}

export function ReactSwarm({ config }: { config: SwarmConfig }) {
  const [count, setCount] = useState(config.count);
  const [items, setItems] = useState<ParticleInit[]>(() =>
    generateParticles(config.count),
  );
  const [tick, setTick] = useState(0);
  const [mx, setMx] = useState(STAGE_W * 0.5);
  const [my, setMy] = useState(STAGE_H * 0.5);
  const [mode, setMode] = useState<number>(config.mode);
  const [strength, setStrength] = useState(BASE_STRENGTH);
  const [slowMo, setSlowMo] = useState(0);

  function setParticleCount(nextCount: number) {
    setCount(nextCount);
    config.onCountChange(nextCount);
    setItems((prev) => {
      if (nextCount === prev.length) return prev;
      if (nextCount > prev.length) {
        return [...prev, ...generateParticles(nextCount - prev.length, prev.length)];
      }
      return prev.slice(0, nextCount);
    });
  }

  function setFieldMode(nextMode: SwarmMode) {
    setMode(nextMode);
    config.onModeChange(nextMode);
  }

  useLayoutEffect(() => {
    config.onMounted();
  }, []);

  useEffect(() => {
    let rafId = 0;
    const loop = () => {
      setTick((t) => t + 1);
      rafId = requestAnimationFrame(loop);
    };
    rafId = requestAnimationFrame(loop);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Tab") {
        e.preventDefault();
        setCount((prevCount) => {
          const nextCount = prevCount === 1000 ? 2000 : 1000;
          config.onCountChange(nextCount);
          setItems((prev) =>
            nextCount > prev.length
              ? [...prev, ...generateParticles(nextCount - prev.length, prev.length)]
              : prev.slice(0, nextCount),
          );
          return nextCount;
        });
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

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  const pointer = { mx, my };
  const control = { mode, strength, slowMo };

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
          <button className={mode === 1 ? "field-btn active" : "field-btn"} onClick={() => setFieldMode(1)}>
            <kbd>1</kbd> Vortex
          </button>
          <button className={mode === 0 ? "field-btn active" : "field-btn"} onClick={() => setFieldMode(0)}>
            <kbd>2</kbd> Attract
          </button>
          <button className={mode === 2 ? "field-btn active" : "field-btn"} onClick={() => setFieldMode(2)}>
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
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          setMx(Math.max(0, Math.min(STAGE_W, e.clientX - rect.left)));
          setMy(Math.max(0, Math.min(STAGE_H, e.clientY - rect.top)));
        }}
      >
        <ControlCtx.Provider value={control}>
          <PointerCtx.Provider value={pointer}>
            <CursorGlow />
            <TickCtx.Provider value={tick}>
              {items.map((item) => (
                <Particle key={item.id} init={item} />
              ))}
            </TickCtx.Provider>
          </PointerCtx.Provider>
        </ControlCtx.Provider>
      </div>
    </div>
  );
}

export function mountReact(container: HTMLElement, config: SwarmConfig): () => void {
  const root = createRoot(container);
  root.render(<ReactSwarm config={config} />);
  return () => {
    root.unmount();
  };
}
