/** @jsxImportSource solid-js */
import { render } from "solid-js/web";
import { createEffect, createSignal, For, onCleanup, onMount } from "solid-js";
import {
  BOUNCE,
  GRAVITY,
  STAGE_MAX_X,
  STAGE_MAX_Y,
  type ParticleInit,
} from "../types.ts";

function CleanCanvas(props: {
  ctx: CanvasRenderingContext2D;
  tick: () => number;
}) {
  createEffect(() => {
    props.tick();
    props.ctx.clearRect(0, 0, 800, 500);
    props.ctx.fillStyle = "#58a6ff";
  });
  return null;
}

function Particle(props: {
  ctx: CanvasRenderingContext2D;
  init: ParticleInit;
  tick: () => number;
}) {
  let x = props.init.x;
  let y = props.init.y;
  let vx = props.init.vx;
  let vy = props.init.vy;

  createEffect(() => {
    if (props.tick() > 0) {
      vy += GRAVITY;
      x += vx;
      y += vy;
      if (x < 0) {
        x = 0;
        vx = -vx;
      } else if (x > STAGE_MAX_X) {
        x = STAGE_MAX_X;
        vx = -vx;
      }
      if (y < 0) {
        y = 0;
        vy = -vy;
      } else if (y > STAGE_MAX_Y) {
        y = STAGE_MAX_Y;
        vy = -vy * BOUNCE;
      }
    }
    props.ctx.fillRect(x, y, 4, 4);
  });

  return null;
}

export function SolidApp(props: {
  ctx: CanvasRenderingContext2D;
  items: ParticleInit[];
}) {
  const [tick, setTick] = createSignal(0);

  onMount(() => {
    let rafId = 0;
    const loop = () => {
      setTick((t) => t + 1);
      rafId = requestAnimationFrame(loop);
    };
    rafId = requestAnimationFrame(loop);
    onCleanup(() => cancelAnimationFrame(rafId));
  });

  return (
    <>
      <CleanCanvas ctx={props.ctx} tick={tick} />
      <For each={props.items}>
        {(item) => <Particle ctx={props.ctx} init={item} tick={tick} />}
      </For>
    </>
  );
}

export function mountSolid(
  container: HTMLElement,
  items: ParticleInit[],
): () => void {
  const canvas = document.createElement("canvas");
  canvas.width = 800;
  canvas.height = 500;
  canvas.style.display = "block";
  container.appendChild(canvas);
  const ctx = canvas.getContext("2d")!;

  const host = document.createElement("div");
  const dispose = render(() => <SolidApp ctx={ctx} items={items} />, host);
  return () => {
    dispose();
    canvas.remove();
  };
}
