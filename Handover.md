# SoAR 项目交接提示词

你正在接手 SoAR。请用中文与我协作。先读完 `docs/Design.md`，再对照当前工作区的源码与测试。设计文档定义目标语义，第 6 节是实现与验证清单。下文用于定位工作，若有差异，以我最新的指示和设计文档为准。

## 接手后的第一步

1. 运行 `git status --short`，保留已有修改。交接时 `docs/Design.md` 已修改，`bench/` 下有尚未跟踪的文件。只看 Git 提交会漏掉这些工作。若存在旧的仓库打包文本，请以实时源码为准。
2. 运行 `pnpm test` 和 `pnpm typecheck` 建立基线。交接时 Vitest 11 个测试文件、96 个测试全部通过，类型检查通过。现有测试中仍有不少覆盖旧语义，测试全绿不能证明已经符合新设计。
3. 对照第 6 节，按「已实现 / 部分实现 / 未实现 / 旧行为冲突」整理差距，给出源码位置和测试依据。优先检查一个状态从源码解析到生成代码、调度、Hook 和 Host 的完整路径。若我只要求熟悉项目，先报告，不自行开始大规模迁移。
4. 当我要求继续实现时，建议先让最小的单组件例子跑通新调度语义，再按依赖拆分 Memo 分析、生命周期与 Cleanup、全程序 System 管线和动态列表。每次只推进一项可验证的行为。这个顺序是建议，具体以当前任务为准。

## 源码导航与现状

| 路径 | 接手时重点检查 |
| --- | --- |
| `packages/compiler/src/index.ts`、`parse.ts`、`ir.ts` | 编译入口、TSRX 解析和 IR。当前解析器仍要求 `useMemo(fn, deps)`，Hook 名单尚无 `useList` |
| `packages/compiler/src/rewrite.ts`、`codegen.ts` | 词法绑定、响应式读写改写、生成的 System 和 Host 代码。仍有 `.$`、`trySet` 和脏掩码路径 |
| `packages/runtime/src/primitives.ts`、`primitives.typecheck.ts` | 原语签名、品牌类型和类型验证。当前 Atomic 类型仍暴露 `$` |
| `packages/runtime/src/index.ts` | `scheduleFlush`、`flush`、Archetype、System、代际与 HostAdapter。仍有 dirty 存储 |
| `packages/dom/src/index.ts` | DOM 宿主适配，注意宿主顺序与表中物理顺序分离 |
| `packages/compiler/src/__tests__/compiled-module.ts` | 用内联源码编译、加载并执行模块的测试辅助函数 |
| `packages/compiler/src/__tests__/`、`packages/runtime/src/index.test.ts` | 重点看 contracts、dependency-history、pipeline-order、generational-write、for、integration、rewrite 和 codegen |

不要仅凭解析器识别某种语法就认定运行时已支持。特别检查 Cleanup 是否真正登记和执行、跨模块组件是否真正进入全程序编译、生成代码是否仍依赖旧调度。

## 已确定的核心语义

### 状态与调度

```text
set_state 或列表命令入队
    ↓
scheduleFlush()  // 微任务合并
    ↓
flush()
    ├── swapAtomics()
    ├── applyListCommands()
    ├── executeSystems()
    └── commit(hosts)
```

- 当前值 `x` 在本轮不变。`x.next` 同步暂存，任何来源的写入均在下一轮开始时提交。flush 期间请求下一轮，不重入。只读 Prop 没有写权限。
- 只有事件、外部异步、Props 和 Effect 回调可以读写本地 `.next`。赋值必须是独立语句。首次显式 `x.next = ...;` 后，当前回调同一词法块后续语句及其内层块才可读。分支权限不合并，嵌套回调不继承。禁止 `x.next++`。**我已明确要求暂不处理 switch/case 特例，不要为此停下或反复征询。**
- 使用定宽 TypedArray 列。Atomic 有当前列和暂存列，Memo 只有当前列。被订阅时各自增加共享的上一轮值列。Atomic 每轮推进，Memo 到声明位置才推进，跳过重算也要更新上一轮值。用 `Object.is` 比较定宽转换后的值。第一版不引入脏位或逐 Hook 快照。
- `useMemo<T>(fn)` 纯计算，沿真实符号绑定和调用链静态收集依赖，读其他 Memo 时止于它的结果。`useEffect(fn, [deps])` 要求显式非空依赖，只按列出的依赖触发。二者按声明顺序单遍执行。增量更新 `x.update(fn)` 留在第 7 节杂项，优先级低，不授予读取 `.next` 的权限。

### 生命周期

- `init` 按源码顺序执行普通语句、初始化状态、无条件执行首次 Memo 和 Effect、登记 Cleanup。同一实例本轮不再 update。保留的实例只按依赖更新。Hook 不允许读取组件中后声明的变量，对应编译检查为极低优先级 TODO。
- 组件顶层在模板前用 `return () => ...` 声明 Cleanup。确定卸载的整棵子树跳过本轮 Hook。先移除 Host，再按 System 顺序执行一次 Cleanup，最后释放或重置存储。后代清理仍需读取的父级数据必须保留。
- Cleanup 读取源值当前列，不额外重算。允许释放外部资源。禁止直接或通过同步辅助函数、Props 回调读写 `.next`、更新响应式状态或提交列表命令。
- 内联条件分支各有独立代际。祖先退出时，仍挂载的后代也要退出并递增各自代际。旧异步回调不能污染复用 ID 或重新挂载的分支。

### 列表、System 与 Host

- `useList<T>(initialItems?)` 的 T 是含 `id: EntityId` 的定长结构体，其余字段为定宽原子类型。初始数组及 `add` 输入省略 ID，框架自动生成。初始项挂载当轮可见。列表和 item 只读，运行时状态归组件。保留 `@for`，显式传 `id={item.id}` 与共享的 `onDestroy={particles.remove}`。
- `add/remove/clear` 记录命令，下轮按顺序提交。普通初始化语句和 Cleanup 禁止调用。同批新增又删除不挂载。列表项身份、每个循环自己的 Entity 身份和物理行号需要区分。
- 全 App 静态编译固定 System 数组，按展开后的语法层级广度优先排列，禁止 System 嵌套调用。每个 `@for` 独立建表并切分 System。两个循环之间的静态组件继续共享父表，init、update、cleanup 全部按切分位置执行。条件分支强制内联，遇到 `@for` 切分。已放弃按 AST 复杂度动态决定内联。
- 父先于子，同一实例内按声明顺序。**同一个循环的不同迭代项不保证三个生命周期阶段的相对顺序。** 使用 Swap Remove + FreeList，稳定 ID 与物理行分离，补位修复映射和跨表引用。表内 Hooks 直接按连续物理行访问，不为每个 Entity 动态分派函数。
- Renderer 独立保证 Host 排列。DOM 必须保持模板和逻辑列表顺序，绘制顺序无关的粒子可按物理行提交。删除 B 后物理顺序可为 A、E、C、D，DOM 必须为 A、C、D、E。

## 如何验证

优先用下列情形验证语义，具体例子和真值表见设计文档。

| 场景 | 预期 |
| --- | --- |
| 事件提交 x 变化，Effect 内 y 从 9 暂存为 10 | 本轮 Memo 和 Effect 响应 x，本轮 Host 仍读 y=9，下一轮显示 10 |
| 初次挂载 Effect 把 x 从 0 暂存为 1 | 两轮 Host 依次为 0、1，挂载轮不重复 update |
| 同轮父级状态变化和子级卸载 | 第 4.5.1 节两例 Cleanup 分别读到 1、0 和 2、0 |
| 两个列表各一个 Card，中间有 Panel | 三个阶段各自遵循 Card1 → Panel → Card2 |
| 删除非尾项并复用 ID | 补位实体不重新初始化，旧回调失效，存活回调仍定位正确 |

- 修复偏差时先写红灯测试，运行并确认失败原因，再做最小修改，跑到绿灯。优先 Vitest snapshot，配合行为断言。迁移旧断言时逐项核对差异，避免盲目刷新快照。
- **测试禁止引入 examples 中的内容，尽量避免 node:fs。** 使用内联 TSRX 和已有测试辅助函数。可用 `pnpm exec vitest run packages/compiler/src/__tests__/pipeline-order.test.ts` 单跑。完成后运行 `pnpm test`、`pnpm typecheck` 和 `git diff --check`，如实报告失败及未覆盖部分。
- TurboFan 能优化高频 Hooks 循环是硬约束。涉及热路径时分别计时和检查优化日志。例如 `node bench/entities.mjs 1000000 --chunks` 与 `node --trace-opt --trace-deopt bench/entities.mjs 100000 --chunks`。已有报告见 `bench/README.md`、`bench/layouts.md`、`bench/entities.md`、`bench/chunks.md`。这些是 Node 微基准，不能替代对实际生成代码的验证。其他性能优化暂缓。
- 沟通时一次讨论一个最高优先级问题，先给合法代码例子和实际可观察的差异，适合时用真值表。区分设计冲突、语义缺失和实现细节。不要把尚未确认的建议写成已决定的要求。
