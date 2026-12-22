import { createContext, type Reactive } from "levia-js";

export const ThemeCtx = createContext<{
  mode: Reactive<string>;
  accent: Reactive<string>;
  fontSize: number;
  onToggleMode: () => void;
  onCycleAccent: () => void;
}>();
