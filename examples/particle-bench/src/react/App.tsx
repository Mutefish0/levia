/** @jsxImportSource react */
import { createRoot } from "react-dom/client";
import React, { useEffect, useRef, useState } from "react";
import {
  BOUNCE,
  GRAVITY,
  STAGE_MAX_X,
  STAGE_MAX_Y,
  type ParticleInit,
} from "../types.ts";

function CleanCanvas({
  ctx,
}: {
  ctx: CanvasRenderingContext2D;
  tick: number;
}) {
  ctx.clearRect(0, 0, 800, 500);
  ctx.fillStyle = "#58a6ff";
  return null;
}

function Particle({
  ctx,
  init,
  tick,
}: {
  ctx: CanvasRenderingContext2D;
  init: ParticleInit;
  tick: number;
}) {
  const stateRef = useRef<{ x: number; y: number; vx: number; vy: number } | null>(null);
  if (stateRef.current === null) {
    stateRef.current = { x: init.x, y: init.y, vx: init.vx, vy: init.vy };
  }
  const s = stateRef.current;

  if (tick > 0) {
    s.vy += GRAVITY;
    s.x += s.vx;
    s.y += s.vy;
    if (s.x < 0) {
      s.x = 0;
      s.vx = -s.vx;
    } else if (s.x > STAGE_MAX_X) {
      s.x = STAGE_MAX_X;
      s.vx = -s.vx;
    }
    if (s.y < 0) {
      s.y = 0;
      s.vy = -s.vy;
    } else if (s.y > STAGE_MAX_Y) {
      s.y = STAGE_MAX_Y;
      s.vy = -s.vy * BOUNCE;
    }
  }

  ctx.fillRect(s.x, s.y, 4, 4);
  return null;
}

export function ReactApp({
  ctx,
  items,
}: {
  ctx: CanvasRenderingContext2D;
  items: ParticleInit[];
}) {
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let rafId = 0;
    const loop = () => {
      setTick((t) => t + 1);
      rafId = requestAnimationFrame(loop);
    };
    rafId = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(rafId);
  }, []);

  return (
    <>
      <CleanCanvas ctx={ctx} tick={tick} />
      {items.map((item) => (
        <Particle key={item.id} ctx={ctx} init={item} tick={tick} />
      ))}
    </>
  );
}

export function mountReact(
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
  const root = createRoot(host);
  root.render(<ReactApp ctx={ctx} items={items} />);
  return () => {
    root.unmount();
    canvas.remove();
  };
}
