import { describe, expect, it } from "vitest";
import { compile } from "@levia/compiler";
import { dom } from "./compiler.ts";

describe("@levia/dom/compiler: zero-overhead DOM CompilerBackend", () => {
  it("emits compile-time HTML templates, direct DOM writes, $$click delegation, and zero HostAdapter calls", () => {
    const { code } = compile(
      `
      import { useList, useState, List, type i32 } from "levia-js";

      type RowItem = { n: i32 };

      function Row(props: { n: i32; selected: i32; onSelect: (id: i32) => void }) {
        return (
          <tr className={props.selected === props.n ? "danger" : ""}>
            <td className="col-md-1">{props.n}</td>
            <td className="col-md-4">
              <a onClick={() => props.onSelect(props.n)}>item-{props.n}</a>
            </td>
          </tr>
        );
      }

      export function App() {
        const [selected, setSelected] = useState<i32>(0);
        const rows = useList<RowItem>([]);
        return (
          <table>
            <tbody>
              <List of={rows}>
                {(it) => (
                  <Row
                    id={it.id}
                    n={it.n}
                    selected={selected}
                    onSelect={(v) => {
                      setSelected(v);
                    }}
                  />
                )}
              </List>
            </tbody>
          </table>
        );
      }
      `,
      "App.tsx",
      { backend: dom() },
    );

    // Zero runtime HostAdapter calls
    expect(code).not.toContain("setHostProp");
    expect(code).not.toContain("createHost");
    expect(code).not.toContain("createTemplate");
    expect(code).not.toContain("insertHost");
    expect(code).not.toContain("removeHost");
    expect(code).not.toContain("new Function");

    // Direct DOM codegen from @levia/dom/compiler
    expect(code).toMatch(
      /import\s*\{[\s\S]*delegateEvents as _\$delegateEvents[\s\S]*getDomRoot as _\$root[\s\S]*swapNodes as _\$swapNodes[\s\S]*template as _\$template[\s\S]*\}\s*from\s*["']@levia\/dom["'];/,
    );
    expect(code).toContain('_$delegateEvents(["click"]);');
    expect(code).toContain('_$template("<tr><td class=\\"col-md-1\\"> </td><td class=\\"col-md-4\\"><a> </a></td></tr>")');
    expect(code).toContain(".firstChild.data =");
    expect(code).toContain(".$$click = __levia_ev_");
    expect(code).toContain(".$$clickId = __id");
    expect(code).toContain("function __levia_ev_0(__id, __myGen)");
    expect(code).toContain("__frag_p.remove()");
    expect(code).toContain('.textContent = ""');
  });

  it("extracts root static shell and list <template> tags into index.html during production build", () => {
    const backend = dom();
    backend.onBuildStart?.({ mode: "build" });

    const { code } = compile(
      `
      import { useList, useState, List } from "levia-js";

      function Row(props: { label: string }) {
        return (
          <tr>
            <td>{props.label}</td>
          </tr>
        );
      }

      export function App() {
        const [count, setCount] = useState<number>(0);
        const rows = useList<{ label: string }>([]);
        return (
          <div className="container">
            <h1>Levia</h1>
            <button id="inc" onClick={() => { setCount(count + 1); }}>Inc</button>
            <table>
              <tbody>
                <List of={rows}>{(it) => <Row label={it.label} />}</List>
              </tbody>
            </table>
          </div>
        );
      }
      `,
      "App.tsx",
      { backend },
    );

    // Zero raw HTML template strings in JS bundle
    expect(code).toContain('hydrateRoot as _$hydrateRoot');
    expect(code).toContain('templateFromId as _$templateFromId');
    expect(code).toContain('_$hydrateRoot("0", "__c_r0")');
    expect(code).toContain('_$templateFromId("__c_t0")');
    expect(code).toContain('if (!__h.parentNode) (_$root()).appendChild(__h);');
    expect(code).not.toContain('<h1>Levia</h1>');
    expect(code).not.toContain('<tr><td> </td></tr>');

    // Injects root shell into #main and list <template> before </body>
    const indexHtml = `<!doctype html><html><body><div id="main"></div></body></html>`;
    const outHtml = backend.transformDocument!(indexHtml);
    expect(outHtml).toContain(
      '<div id="main"><div data-c-r="0" class="container"><h1>Levia</h1><button id="inc">Inc</button><table><tbody></tbody></table></div></div>',
    );
    expect(outHtml).toContain(
      '<template id="__c_t0"><tr><td> </td></tr></template></body>',
    );

    // Graceful fallback when mount container is missing in index.html
    const customHtml = `<!doctype html><html><body><div id="custom-mount"></div></body></html>`;
    const fallbackOut = backend.transformDocument!(customHtml);
    expect(fallbackOut).toContain('<div id="custom-mount"></div>');
    expect(fallbackOut).toContain(
      '<template id="__c_r0"><div class="container"><h1>Levia</h1><button id="inc">Inc</button><table><tbody></tbody></table></div></template>',
    );
    expect(fallbackOut).toContain(
      '<template id="__c_t0"><tr><td> </td></tr></template></body>',
    );
  });

  it("bakes static literal props passed across multiple nested components directly into HTML templates", () => {
    const backend = dom();
    backend.onBuildStart?.({ mode: "build" });

    const { code } = compile(
      `
      import { useState } from "levia-js";

      function Button(props: { id: string; title: string; onClick: () => void }) {
        return <button id={props.id} type="button" onClick={props.onClick}>{props.title}</button>;
      }

      function Toolbar(props: { actionId: string; actionLabel: string; onAction: () => void }) {
        return <Button id={props.actionId} title={props.actionLabel} onClick={props.onAction} />;
      }

      export function App() {
        const [count, setCount] = useState<number>(0);
        return (
          <div className="container">
            <Toolbar actionId="run" actionLabel="Create 1,000 rows" onAction={() => { setCount(count + 1); }} />
          </div>
        );
      }
      `,
      "App.tsx",
      { backend },
    );

    const outHtml = backend.transformDocument!(
      `<!doctype html><html><body><div id="main"></div></body></html>`,
    );
    expect(outHtml).toContain(
      '<div id="main"><div data-c-r="0" class="container"><button id="run" type="button">Create 1,000 rows</button></div></div>',
    );
    // No runtime setProp("id") or .firstChild.data = "Create 1,000 rows" emitted
    expect(code).not.toContain('_$setProp(');
    expect(code).not.toContain('Create 1,000 rows');
  });
});
