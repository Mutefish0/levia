import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { loadSource } from "./compiled-module.ts";

describe("Levia Integration: TSX <If> 0..1 Flattening & 4-Phase Execution", () => {
  it("executes <If>/<else> transitions with next-round Effect clamping", () => {
    const mod = loadSource(`
      import {
        useSource,
        useMemo,
        useEffect,
        If,
        type bool,
        type f32,
        type i32,
      } from "levia-js";

      export function Actor(props: { initHp: number; initX: number }) {
        const hp = useSource<i32>(props.initHp);
        const x = useSource<f32>(props.initX);
        const isAlive = useMemo<bool>(() => hp > 0);
        const displayHp = useMemo<i32>(() => (hp > 0 ? hp : 0));

        useEffect(() => {
          if (hp < 0) {
            hp.next = 0;
          }
        }, [hp]);

        return (
          <>
            <host
              kind="root"
              x={x}
              onDamage={(dmg: number) => { hp.next = hp - dmg; }}
              onRevive={(nextHp: number) => { hp.next = nextHp; }}
            />
            <If when={isAlive} else={<host kind="tombstone" />}>
              <host
                kind="hpBar"
                hp={displayHp}
                onHeal={() => { hp.next = hp + 10; }}
              />
            </If>
          </>
        );
      }
    `);

    const root0 = mod.Actor({ initHp: 50, initX: 12.5 });
    const root1 = mod.Actor({ initHp: 0, initX: 30 });

    expect(root0.props.kind).toBe("root");
    expect(root0.props.x).toBe(12.5);
    expect(mod.Actor_Table.cols.__if0[0]).toBe(1);
    expect(mod.Actor_Table.cols.host1[0].props.kind).toBe("hpBar");
    expect(mod.Actor_Table.cols.host1[0].props.hp).toBe(50);
    expect(mod.Actor_Table.cols.host2[0]).toBeNull();

    expect(mod.Actor_Table.cols.__if0[1]).toBe(2);
    expect(mod.Actor_Table.cols.host1[1]).toBeNull();
    expect(mod.Actor_Table.cols.host2[1].props.kind).toBe("tombstone");

    // Pass 1: hp commits 50 -> -30, isAlive -> false (switches to tombstone), Effect stages hp.next = 0
    root0.props.onDamage(80);
    runtime.flushPass();

    expect(mod.Actor_Table.cols.hp[0]).toBe(-30);
    expect(mod.Actor_Table.cols.hp__next[0]).toBe(0);
    expect(mod.Actor_Table.cols.__if0[0]).toBe(2);
    expect(mod.Actor_Table.cols.host1[0]).toBeNull();

    // Pass 2: hp commits -30 -> 0 -> converged -> commits tombstone host
    runtime.flushPass();
    expect(mod.Actor_Table.cols.hp[0]).toBe(0);
    expect(mod.Actor_Table.cols.host1[0]).toBeNull();
    expect(mod.Actor_Table.cols.host2[0].props.kind).toBe("tombstone");

    // Revive: switches back to then branch
    root0.props.onRevive(25);
    runtime.flush();
    expect(mod.Actor_Table.cols.__if0[0]).toBe(1);
    expect(mod.Actor_Table.cols.host2[0]).toBeNull();
    expect(mod.Actor_Table.cols.host1[0].props.hp).toBe(25);

    mod.Actor_Table.cols.host1[0].props.onHeal();
    runtime.flush();
    expect(mod.Actor_Table.cols.host1[0].props.hp).toBe(35);
  });
});
