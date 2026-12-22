/** @jsxImportSource @levia/dom */
import { useSource } from "levia-js";
import { ThemeCtx } from "./theme.ts";
import { Panel } from "./Panel.tsx";

const ACCENTS = ["#2ea043", "#2f81f7", "#a371f7"];

function nextAccent(cur: string): string {
  const idx = ACCENTS.indexOf(cur);
  return ACCENTS[(idx + 1) % ACCENTS.length];
}

export function App() {
  const mode = useSource<string>("dark");
  const accent = useSource<string>(ACCENTS[0]);

  const scopedMode = useSource<string>("light");
  const scopedAccent = useSource<string>(ACCENTS[2]);

  return (
    <div className="layout">
      <ThemeCtx.Provider
        mode={mode}
        accent={accent}
        fontSize={14}
        onToggleMode={() => {
          mode.next = mode === "dark" ? "light" : "dark";
        }}
        onCycleAccent={() => {
          accent.next = nextAccent(accent);
        }}
      >
        <Panel title="Root Theme Provider" />

        <ThemeCtx.Provider
          mode={scopedMode}
          accent={scopedAccent}
          fontSize={16}
          onToggleMode={() => {
            scopedMode.next = scopedMode === "dark" ? "light" : "dark";
          }}
          onCycleAccent={() => {
            scopedAccent.next = nextAccent(scopedAccent);
          }}
        >
          <Panel title="Nested Shadowing Provider" />
        </ThemeCtx.Provider>
      </ThemeCtx.Provider>
    </div>
  );
}
