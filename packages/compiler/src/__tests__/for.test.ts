import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { loadSource } from "./compiled-module.ts";

describe("Levia Integration: <List> + useList + ParticleSwarm Physics (Design 2.4)", () => {
  it("drives physics with [props.tick] only, ignores gravity change until next tick, and self-destroys via shared particles.remove", () => {
    const mod = loadSource(`
      import {
        useState,
        useEffect,
        useList,
        List,
        type Reactive,
        type f32,
        type i32,
      } from "levia-js";

      type ParticleInit = { x: f32; y: f32 };

      function Particle(props: {
        x: f32;
        y: f32;
        tick: Reactive<i32>;
        gravity: Reactive<f32>;
        onDestroy: (id: number) => void;
      }) {
        const [x, setX] = useState<f32>(props.x);
        const [y, setY] = useState<f32>(props.y);
        const [vy, setVy] = useState<f32>(0);

        useEffect(() => {
          if (props.tick > 0) {
            const nextVy = vy + props.gravity;
            const nextY = y + nextVy;
            setVy(nextVy);
            setY(nextY);
            if (nextY > 100) props.onDestroy(props.id);
          }
        }, [props.tick]);

        return <host kind="particle" x={x} y={y} />;
      }

      export function Swarm() {
        const [tick, setTick] = useState<i32>(0);
        const [gravity, setGravity] = useState<f32>(10);
        const particles = useList<ParticleInit>([
          { x: 1, y: 0 },
          { x: 2, y: 95 },
        ]);

        return (
          <>
            <host
              kind="swarm"
              onTick={() => { setTick(tick + 1); }}
              onSetGravity={(g: number) => { setGravity(g); }}
            />
            <List of={particles}>
              {(item) => (
                <Particle
                  id={item.id}
                  x={item.x}
                  y={item.y}
                  tick={tick}
                  gravity={gravity}
                  onDestroy={particles.remove}
                />
              )}
            </List>
          </>
        );
      }
    `);

    const root = mod.Swarm();
    const pArch = mod.Swarm_List0_Table;
    expect(pArch.count).toBe(2);

    // Changing gravity alone must NOT advance particles (Effect only subscribes [props.tick])
    root.props.onSetGravity(20);
    runtime.flush();
    expect(pArch.cols.c0_y[0]).toBe(0);
    expect(pArch.cols.c0_y[1]).toBe(95);

    // Tick 1: Effect uses latest committed gravity=20:
    // particle 0 stages vy=20, y=20; particle 1 stages vy=20, y=115 (>100 -> calls onDestroy!)
    root.props.onTick();
    runtime.flush();
    // Staged writes commit on next round; particle 1 remove command also commits on next round
    runtime.flush();

    expect(pArch.count).toBe(1);
    expect(pArch.cols.c0_x[0]).toBe(1);
    expect(pArch.cols.c0_y[0]).toBe(20);
  });
});
