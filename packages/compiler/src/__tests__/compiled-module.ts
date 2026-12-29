import { afterEach } from "vitest";
import * as runtime from "levia-js";
import { compile } from "../parse.ts";
const dispose: Array<() => void> = [];
afterEach(() => {
  while (dispose.length) dispose.pop()!();
  runtime.flush();
});

export function load(body: string, args = "props: any") {
  return loadSource(`export function Box(${args}) { ${body} }`);
}
export function loadSource(source: string) {
  return loadCompiled(compile(source).code);
}
export function loadCompiled(code: string) {
  const names = Array.from(
    code.matchAll(/export (?:const|function) (\w+)/g),
    (m) => m[1],
  );
  const js = code
    .replace(/^import ([\s\S]*?) from ["']levia-js["'];/m, "const $1 = rt;")
    .replace(/export /g, "");
  const mod = new Function("rt", js + "\nreturn {" + names.join(",") + "}")(
    runtime,
  );
  for (const key of names) if (key.endsWith("_dispose")) dispose.push(mod[key]);
  return mod;
}
