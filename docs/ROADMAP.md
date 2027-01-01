# Levia Roadmap & TODO

Planned compiler improvements, bug fixes, and performance investigations.

## Compiler Features & Fixes

- [ ] **Recursive components**
  - Lift the current acyclic component graph restriction so self-referencing components (e.g. `TreeNode`, nested menus, comment threads) compile cleanly.
  - Direction: detect cycles in the component call graph and compile recursive components into a self-referencing table (reusing O(1) cross-table `parentRow` pointers and dynamic child mounting).

## Dev Experience & Build Performance

- [ ] **Benchmark HMR compile latency on medium/large projects & explore incremental compilation**
  - Measure end-to-end HMR recompile time as component count, file count, and table count scale up to medium/large apps.
  - If full-graph recompilation becomes a bottleneck:
    1. Explore incremental / per-module compilation leveraging the dev-mode table partition boundaries (`stableTableKey` + `componentToTables`).
    2. Profile and optimize toolchain bottlenecks (AST parsing, flattening, codegen).
