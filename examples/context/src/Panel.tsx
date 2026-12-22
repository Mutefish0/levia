/** @jsxImportSource @levia/dom */
import { useContext } from "levia-js";
import { ThemeCtx } from "./theme.ts";

function ThemeBadge() {
  // Whole-object useContext
  const theme = useContext(ThemeCtx);
  return (
    <div className="badge">
      Mode: {theme.mode} · Accent: {theme.accent} · Size: {theme.fontSize}px
    </div>
  );
}

function ThemeActions() {
  // 1-level destructured useContext (reactivity preserved at compile time)
  const { accent, fontSize, onToggleMode, onCycleAccent } = useContext(ThemeCtx);

  return (
    <div className="actions">
      <button
        style={`background: ${accent}; font-size: ${fontSize}px;`}
        onClick={onToggleMode}
      >
        Toggle Mode
      </button>
      <button
        className="secondary"
        style={`font-size: ${fontSize}px;`}
        onClick={onCycleAccent}
      >
        Cycle Accent
      </button>
    </div>
  );
}

// Intermediate component using 1-level props destructuring;
// completely unaware of ThemeCtx (zero prop drilling).
export function Panel({ title }: { title: string }) {
  const { mode } = useContext(ThemeCtx);

  return (
    <div className={`card ${mode}`}>
      <h2>{title}</h2>
      <ThemeBadge />
      <ThemeActions />
    </div>
  );
}
