/** @jsxImportSource @levia/dom */
import { useState } from "levia-js";
import { ThemeCtx } from "./theme.ts";
import { Panel } from "./Panel.tsx";

const ACCENTS = ["#2ea043", "#2f81f7", "#a371f7"];

function nextAccent(cur: string): string {
  const idx = ACCENTS.indexOf(cur);
  return ACCENTS[(idx + 1) % ACCENTS.length];
}

export function App() {
  const [mode, setMode] = useState<string>("dark");
  const [accent, setAccent] = useState<string>(ACCENTS[0]);

  const [scopedMode, setScopedMode] = useState<string>("light");
  const [scopedAccent, setScopedAccent] = useState<string>(ACCENTS[2]);

  return (
    <div className="layout">
      <ThemeCtx.Provider
        mode={mode}
        accent={accent}
        fontSize={14}
        onToggleMode={() => {
          setMode(mode === "dark" ? "light" : "dark");
        }}
        onCycleAccent={() => {
          setAccent(nextAccent(accent));
        }}
      >
        <Panel title="Root Theme Provider" />

        <ThemeCtx.Provider
          mode={scopedMode}
          accent={scopedAccent}
          fontSize={16}
          onToggleMode={() => {
            setScopedMode(scopedMode === "dark" ? "light" : "dark");
          }}
          onCycleAccent={() => {
            setScopedAccent(nextAccent(scopedAccent));
          }}
        >
          <Panel title="Nested Shadowing Provider" />
        </ThemeCtx.Provider>
      </ThemeCtx.Provider>
    </div>
  );
}
