# Levia Roadmap & TODO

Planned compiler improvements, bug fixes, and performance investigations.

## Compiler Features & Fixes

- [ ] **Static JSX local variables in components**
  - Allow storing JSX elements/fragments in non-reassigned local `const` bindings inside a component body (e.g. `const el = <div>111</div>; const card = <Card />; return <p>{el}{card}</p>`), as well as static conditional assignments (`const content = ok ? el1 : el2`).
  - Direction: track static JSX locals in `parse.ts` (`jsxLocals: Map<string, AstNode>`) and inline them at their `{identifier}` interpolation sites during JSX parsing.

- [ ] **Arbitrary expressions in component & host props**
  - Support passing computed/inline expressions directly as props to child components and host elements (e.g. `<Child value={count + 1} />`, `<div data-x={a + b} />`) without requiring an intermediate `useMemo` or identifier-only binding.
  - Direction: lift reactive prop expressions into implicit derived columns / bindings during parse & flatten, while keeping static expressions evaluated once at mount.

- [ ] **Recursive components**
  - Lift the current acyclic component graph restriction so self-referencing components (e.g. `TreeNode`, nested menus, comment threads) compile cleanly.
  - Direction: detect cycles in the component call graph and compile recursive components into a self-referencing table (reusing O(1) cross-table `parentRow` pointers and dynamic child mounting).

## Dev Experience & Build Performance

- [ ] **Benchmark HMR compile latency on medium/large projects & explore incremental compilation**
  - Measure end-to-end HMR recompile time as component count, file count, and table count scale up to medium/large apps.
  - If full-graph recompilation becomes a bottleneck:
    1. Explore incremental / per-module compilation leveraging the dev-mode table partition boundaries (`stableTableKey` + `componentToTables`).
    2. Profile and optimize toolchain bottlenecks (AST parsing, flattening, codegen).
