import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { compile } from "../project.ts";
import { loadCompiled } from "./compiled-module.ts";

describe("regression: parent static locals & root props passed to child components and <List>", () => {
  it("initializes static columns before child initLines, <Button onClick>, <List> rows, and root props", () => {
    const fixturePath = path.resolve(
      import.meta.dirname,
      "fixtures/child-static-callback-prop.tsx",
    );
    const source = fs.readFileSync(fixturePath, "utf8");
    const { code } = compile(source, fixturePath);

    const hosts: Array<{ tag?: string; props: Record<string, unknown> }> = [];
    const prevAdapter = runtime.setHostAdapter({
      createHost(tag) {
        const node = { tag, props: {} as Record<string, unknown> };
        hosts.push(node);
        return node;
      },
      setHostProp(host, key, value) {
        host.props[key] = value;
      },
      removeHost() {},
    });

    const doneValues: number[] = [];
    try {
      const mod = loadCompiled(code);
      mod.App({ onDone: (v: number) => doneValues.push(v) });

      const span = hosts.find((h) => h.props.id === "out");
      const scaled = hosts.find((h) => h.props.id === "scaled");
      const btnInc = hosts.find((h) => h.props.id === "inc");
      const btnDone = hosts.find((h) => h.props.id === "done");
      const listRows = hosts.filter((h) => h.tag === "li");

      // 1. Child initLines reading parent static local `factor = 3`:
      //    base = 3 * 2 = 6, doubled = 6 * 3 = 18
      expect(scaled?.props.textContent).toBe(18);

      // 2. <Button onClick={inc} /> invokes parent local const callback
      expect(span?.props.textContent).toBe(0);
      expect(typeof btnInc?.props.onClick).toBe("function");
      (btnInc!.props.onClick as () => void)();
      runtime.flush();
      expect(span?.props.textContent).toBe(1);

      // 3. <List> child <Row step={step} onPick={pick} /> reads parent static `step = 10` & callback `pick`
      expect(listRows.map((r) => r.props.textContent)).toEqual([11, 12]);
      (listRows[1].props.onClick as () => void)();
      runtime.flush();
      expect(span?.props.textContent).toBe(12);

      // 4. <Button onClick={finish} /> forwards root component prop `props.onDone`
      (btnDone!.props.onClick as () => void)();
      expect(doneValues).toEqual([12]);
    } finally {
      runtime.setHostAdapter(prevAdapter);
    }
  });
});
