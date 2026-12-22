/** @jsxImportSource solid-js */
import { render } from "solid-js/web";
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  untrack,
  useContext,
  type Accessor,
} from "solid-js";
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

const TickCtx = createContext<{
  tick: Accessor<number>;
}>();

const PointerCtx = createContext<{
  mx: Accessor<number>;
  my: Accessor<number>;
}>();

const ControlCtx = createContext<{
  mode: Accessor<number>;
  strength: Accessor<number>;
  slowMo: Accessor<number>;
}>();

function CursorGlow() {
  const pointer = useContext(PointerCtx)!;
  const control = useContext(ControlCtx)!;
  return (
    <div
      class="cursor-glow"
      style={{
        transform: `translate(${pointer.mx().toFixed(1)}px,${pointer.my().toFixed(1)}px) scale(${control.strength() > BASE_STRENGTH ? 1.5 : 1})`,
      }}
    />
  );
}

function Particle(props: { init: ParticleInit }) {
  const { tick } = useContext(TickCtx)!;
  const { mx, my } = useContext(PointerCtx)!;
  const { mode, strength, slowMo } = useContext(ControlCtx)!;
  const hue = props.init.hue | 0;

  const [x, setX] = createSignal(props.init.x);
  const [y, setY] = createSignal(props.init.y);
  const [vx, setVx] = createSignal(props.init.vx);
  const [vy, setVy] = createSignal(props.init.vy);

  // Identical 7-node derived reactive graph per particle
  const dx = createMemo(() => mx() - x());
  const dy = createMemo(() => my() - y());
  const distSq = createMemo(() => dx() * dx() + dy() * dy() + SOFTENING_SQ);
  const invDist = createMemo(() => 1 / Math.sqrt(distSq()));
  const speed = createMemo(() => Math.sqrt(vx() * vx() + vy() * vy()));
  const opacity = createMemo(() => 0.35 + Math.min(speed() * 0.08, 0.65));
  const angle = createMemo(() => Math.atan2(vy(), vx()));

  createEffect(() => {
    const t = tick();
    if (t === 0) return;

    untrack(() => {
      const curDx = dx();
      const curDy = dy();
      const curDistSq = distSq();
      const curInvDist = invDist();
      const nx = curDx * curInvDist;
      const ny = curDy * curInvDist;
      const accel = (strength() * 140) / curDistSq;
      const m = mode();

      let ax = 0;
      let ay = 0;
      if (m === 0) {
        ax = nx * accel;
        ay = ny * accel;
      } else if (m === 1) {
        ax = -ny * accel * 1.15 + nx * accel * 0.35;
        ay = nx * accel * 1.15 + ny * accel * 0.35;
      } else {
        ax = -nx * accel * 1.4;
        ay = -ny * accel * 1.4;
      }

      const isSlow = slowMo() === 1;
      const dt = isSlow ? 0.2 : 1;
      const damp = isSlow ? 0.997 : DAMPING;
      let nextVx = (vx() + ax * dt) * damp;
      let nextVy = (vy() + ay * dt) * damp;
      let nextX = x() + nextVx * dt;
      let nextY = y() + nextVy * dt;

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
    });
  });

  return (
    <div
      class={`particle c${hue % 6}`}
      style={{
        transform: `translate(${x().toFixed(1)}px,${y().toFixed(1)}px) rotate(${angle().toFixed(2)}rad)`,
        opacity: opacity(),
      }}
    />
  );
}

export function SolidSwarm(props: { config: SwarmConfig }) {
  const [count, setCount] = createSignal(props.config.count);
  const [items, setItems] = createSignal<ParticleInit[]>(
    generateParticles(props.config.count),
  );
  const [tick, setTick] = createSignal(0);
  const [mx, setMx] = createSignal(STAGE_W * 0.5);
  const [my, setMy] = createSignal(STAGE_H * 0.5);
  const [mode, setMode] = createSignal<number>(props.config.mode);
  const [strength, setStrength] = createSignal(BASE_STRENGTH);
  const [slowMo, setSlowMo] = createSignal(0);

  function setParticleCount(nextCount: number) {
    setCount(nextCount);
    props.config.onCountChange(nextCount);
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
    props.config.onModeChange(nextMode);
  }

  onMount(() => {
    let rafId = 0;
    const loop = () => {
      setTick((t) => t + 1);
      rafId = requestAnimationFrame(loop);
    };
    rafId = requestAnimationFrame(loop);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Tab") {
        e.preventDefault();
        setParticleCount(count() === 1000 ? 2000 : 1000);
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

    onCleanup(() => {
      cancelAnimationFrame(rafId);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    });
  });

  return (
    <div>
      <div class="bar">
        <div class="group">
          <span>Particles <kbd>Tab</kbd>:</span>
          <button class={count() === 1000 ? "field-btn active" : "field-btn"} onClick={() => setParticleCount(1000)}>
            1,000
          </button>
          <button class={count() === 2000 ? "field-btn active" : "field-btn"} onClick={() => setParticleCount(2000)}>
            2,000
          </button>
        </div>
        <div class="group">
          <span>Field:</span>
          <button class={mode() === 1 ? "field-btn active" : "field-btn"} onClick={() => setFieldMode(1)}>
            <kbd>1</kbd> Vortex
          </button>
          <button class={mode() === 0 ? "field-btn active" : "field-btn"} onClick={() => setFieldMode(0)}>
            <kbd>2</kbd> Attract
          </button>
          <button class={mode() === 2 ? "field-btn active" : "field-btn"} onClick={() => setFieldMode(2)}>
            <kbd>3</kbd> Repel
          </button>
        </div>
        <div class="group">
          <span class={strength() > BASE_STRENGTH ? "indicator boost active" : "indicator boost"}>
            <kbd>Shift</kbd> Boost
          </span>
          <span class={slowMo() === 1 ? "indicator active" : "indicator"}>
            <kbd>Ctrl</kbd> Slow-Mo
          </span>
        </div>
      </div>

      <div
        class="stage-wrap"
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          setMx(Math.max(0, Math.min(STAGE_W, e.clientX - rect.left)));
          setMy(Math.max(0, Math.min(STAGE_H, e.clientY - rect.top)));
        }}
      >
        <ControlCtx.Provider value={{ mode, strength, slowMo }}>
          <PointerCtx.Provider value={{ mx, my }}>
            <CursorGlow />
            <TickCtx.Provider value={{ tick }}>
              <For each={items()}>{(item) => <Particle init={item} />}</For>
            </TickCtx.Provider>
          </PointerCtx.Provider>
        </ControlCtx.Provider>
      </div>
    </div>
  );
}

export function mountSolid(container: HTMLElement, config: SwarmConfig): () => void {
  const dispose = render(() => <SolidSwarm config={config} />, container);
  config.onMounted();
  return dispose;
}
