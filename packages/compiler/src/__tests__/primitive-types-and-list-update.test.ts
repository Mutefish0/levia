import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as runtime from "levia-js";
import { compile } from "../project.ts";
import { loadCompiled } from "./compiled-module.ts";

describe("standard TS primitive types (number, boolean, string) & live <List> index with Row-owned state", () => {
  it("supports number (f64), boolean (bool), string (string[]), and live index synced after remove", () => {
    const fixturePath = path.resolve(
      import.meta.dirname,
      "fixtures/primitive-types-and-list-update.tsx",
    );
    const source = fs.readFileSync(fixturePath, "utf8");
    const { code } = compile(source, fixturePath);

    // Verify storage mapping: number -> f64, boolean -> bool, string -> string, live index -> u32
    expect(code).toContain('selected: "f64"');
    expect(code).toContain('active: "bool"');
    expect(code).toContain('title: "string"');
    expect(code).toContain('__listIndex: "u32"');
    expect(code).toContain('__item_label: "string"');
    expect(code).not.toContain("__item_label__prev");
    expect(code).not.toContain("__item_rowId__prev");

    const hosts: Array<{ tag?: string; props: Record<string, unknown>; removed?: boolean }> = [];
    const prevAdapter = runtime.setHostAdapter({
      createHost(tag) {
        const node = { tag, props: {} as Record<string, unknown>, removed: false };
        hosts.push(node);
        return node;
      },
      setHostProp(host, key, value) {
        host.props[key] = value;
      },
      removeHost(host) {
        host.removed = true;
      },
    });

    try {
      const mod = loadCompiled(code);
      mod.App();

      const banner = hosts.find((h) => h.props.id === "banner")!;
      const btnToggle = hosts.find((h) => h.props.id === "toggle")!;
      const btnRename = hosts.find((h) => h.props.id === "rename")!;
      const btnUpdate = hosts.find((h) => h.props.id === "update")!;
      const anchors = hosts.filter((h) => h.tag === "a");
      const removeBtns = hosts.filter((h) => h.props["data-remove"] !== undefined);
      const trs = hosts.filter((h) => h.tag === "tr");

      expect(banner.props.textContent).toBe("Levia");
      expect(anchors.map((a) => a.props.textContent)).toEqual([
        "red table",
        "blue chair",
        "green desk",
        "white lamp",
      ]);

      // boolean & string source updates + memo
      (btnToggle.props.onClick as () => void)();
      runtime.flush();
      expect(banner.props.textContent).toBe("Levia!");

      (btnRename.props.onClick as () => void)();
      runtime.flush();
      expect(banner.props.textContent).toBe("Levia JS!");

      // number source selection
      (anchors[1].props.onClick as () => void)();
      runtime.flush();
      expect(trs.map((tr) => tr.props.className)).toEqual(["", "danger", "", ""]);

      // Remove row 0 ("red table") -> remaining rows shift to live indices [0: "blue chair", 1: "green desk", 2: "white lamp"]
      (removeBtns[0].props.onClick as () => void)();
      runtime.flush();
      expect(trs[0].removed).toBe(true);

      // Signal updateTick -> Row's useEffect checks live `props.index % 2 === 0`
      // Must update new index 0 ("blue chair") and new index 2 ("white lamp"), NOT index 1 ("green desk")!
      (btnUpdate.props.onClick as () => void)();
      runtime.flush();
      expect(anchors[1].props.textContent).toBe("blue chair !!!");
      expect(anchors[2].props.textContent).toBe("green desk");
      expect(anchors[3].props.textContent).toBe("white lamp !!!");
    } finally {
      runtime.setHostAdapter(prevAdapter);
    }
  });
});
