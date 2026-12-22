/** @jsxImportSource @levia/dom */
import { render } from "@levia/dom";
import {
  List,
  useSource,
  useResource,
  useEffect,
  useList,
  type Reactive,
  type f32,
} from "levia-js";
import type { ParticleInit } from "../types.ts";

type ParticleItem = {
  x: f32;
  y: f32;
  vx: f32;
  vy: f32;
};

function CleanCanvas(props: { ctx: CanvasRenderingContext2D; tick: Reactive<number> }) {
  useEffect(() => {
    props.ctx.clearRect(0, 0, 800, 500);
    props.ctx.fillStyle = "#58a6ff";
  }, [props.tick]);

  return <></>;
}

function Particle(props: {
  ctx: CanvasRenderingContext2D;
  x: f32;
  y: f32;
  vx: f32;
  vy: f32;
  tick: Reactive<number>;
}) {
  const x = useSource<f32>(props.x);
  const y = useSource<f32>(props.y);
  const vx = useSource<f32>(props.vx);
  const vy = useSource<f32>(props.vy);

  useEffect(() => {
    if (props.tick > 0) {
      let nextVx: number = vx;
      let nextVy = vy + 0.15;
      let nextX = x + nextVx;
      let nextY = y + nextVy;

      if (nextX < 0) {
        nextX = 0;
        nextVx = -nextVx;
      } else if (nextX > 796) {
        nextX = 796;
        nextVx = -nextVx;
      }
      if (nextY < 0) {
        nextY = 0;
        nextVy = -nextVy;
      } else if (nextY > 496) {
        nextY = 496;
        nextVy = -nextVy * 0.92;
      }

      x.next = nextX;
      y.next = nextY;
      vx.next = nextVx;
      vy.next = nextVy;
      props.ctx.fillRect(nextX, nextY, 4, 4);
    } else {
      props.ctx.fillRect(x, y, 4, 4);
    }
  }, [props.tick]);

  return <></>;
}

export function LeviaApp(props: { ctx: CanvasRenderingContext2D; items: ParticleInit[] }) {
  const tick = useSource<number>(0);
  const particles = useList<ParticleItem>(
    props.items.map((item) => ({
      x: item.x,
      y: item.y,
      vx: item.vx,
      vy: item.vy,
    })),
  );

  useResource(
    () => {
      const state = { rafId: 0 };
      const frame = () => {
        tick.next = tick + 1;
        state.rafId = requestAnimationFrame(frame);
      };
      state.rafId = requestAnimationFrame(frame);
      return state;
    },
    (state) => {
      cancelAnimationFrame(state.rafId);
    },
  );

  return (
    <>
      <CleanCanvas ctx={props.ctx} tick={tick} />
      <List of={particles}>
        {(item) => (
          <Particle ctx={props.ctx} x={item.x} y={item.y} vx={item.vx} vy={item.vy} tick={tick} />
        )}
      </List>
    </>
  );
}

export function mountLevia(container: HTMLElement, items: ParticleInit[]): () => void {
  const canvas = document.createElement("canvas");
  canvas.width = 800;
  canvas.height = 500;
  canvas.style.display = "block";
  container.appendChild(canvas);
  const ctx = canvas.getContext("2d")!;

  const dispose = render(() => LeviaApp({ ctx, items }), container);
  return () => {
    dispose();
    canvas.remove();
  };
}
