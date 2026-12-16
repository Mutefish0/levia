export type Framework = "levia" | "solid" | "react";

export interface ParticleInit {
  id: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
}

export interface BenchInstance {
  stepDense(): void;
  stepSparse(start: number, count: number): void;
  destroy(): void;
}

export const STAGE_MAX_X = 792;
export const STAGE_MAX_Y = 492;
export const GRAVITY = 0.15;
export const BOUNCE = 0.92;

export function generateParticles(count: number): ParticleInit[] {
  let seed = 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };

  const items: ParticleInit[] = new Array(count);
  for (let i = 0; i < count; i++) {
    items[i] = {
      id: i,
      x: rand() * STAGE_MAX_X,
      y: rand() * (STAGE_MAX_Y * 0.6),
      vx: (rand() - 0.5) * 6,
      vy: (rand() - 0.5) * 4,
    };
  }
  return items;
}
