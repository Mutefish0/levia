export type Framework = "levia" | "solid" | "react";

/** 0 = Attract, 1 = Vortex, 2 = Repel */
export type SwarmMode = 0 | 1 | 2;

export interface ParticleInit {
  id: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  hue: number;
}

export interface SwarmConfig {
  count: number;
  mode: SwarmMode;
  onCountChange: (count: number) => void;
  onModeChange: (mode: SwarmMode) => void;
  onMounted: () => void;
}

export const STAGE_W = 880;
export const STAGE_H = 540;
export const STAGE_MAX_X = STAGE_W - 8;
export const STAGE_MAX_Y = STAGE_H - 8;
export const DAMPING = 0.985;
export const BOUNCE = 0.85;
export const SOFTENING_SQ = 400;
export const BASE_STRENGTH = 14;
export const BOOST_STRENGTH = 48;
export const DEFAULT_COUNT = 1000;

export function generateParticles(count: number, startId = 0): ParticleInit[] {
  let seed = (1337 + startId * 7919) >>> 0;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };

  const cx = STAGE_W * 0.5;
  const cy = STAGE_H * 0.5;
  const items: ParticleInit[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const id = startId + i;
    const angle = rand() * Math.PI * 2;
    const radius = 30 + Math.sqrt(rand()) * 220;
    const tangent = angle + Math.PI * 0.5;
    const orbitalSpeed = 1.2 + rand() * 2.2;
    items[i] = {
      id,
      x: cx + Math.cos(angle) * radius,
      y: cy + Math.sin(angle) * radius,
      vx: Math.cos(tangent) * orbitalSpeed,
      vy: Math.sin(tangent) * orbitalSpeed,
      hue: (id * 137.508) % 360,
    };
  }
  return items;
}
