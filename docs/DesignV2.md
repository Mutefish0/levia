# Levia v2 核心设计：SoA 零 GC 列式流数据库（Mini-DBSP）

本文定义 Levia v2 的目标架构与语义规范。

Levia v2 采用**编译期声明式 UI + 运行时纯列式流数据库**的两层设计：开发者编写类型安全的声明式 TSX 组件；全程序编译器在构建期彻底消除“组件”抽象，将整个应用编译为一组**定宽列式表（Table）**与一条**静态增量算子管线（Mini-DBSP Dataflow Pipeline）**。

---

## 1. 架构定位与核心模型

### 1.1 运行时无组件：纯内存列式流数据库

编译完成后，运行时不再存在组件树、闭包订阅链表或虚拟 DOM。整个应用退化为一个纯粹的内存列式数据库：

- 根组件 `App` 是一张只有 1 行（`count = 1`）的表；
- 每个 `<List>` 是一张包含 $N$ 行（`count = N`）的子表，通过外键列 `__parentId` 关联父表；
- 两者在存储结构、事务提交和增量算子调度上**本质完全一致**。

| 流数据库核心概念 | 职责（对应 V1 概念） |
| --- | --- |
| **Table（列式表）** | SoA 密排定宽列存储（`TypedArray`）与代际索引（`rowToId / idToRow / alive / gen`）。原 `Archetype` |
| **Row / RowId（物理行 / 主键）** | `RowId` 是表内稳定的逻辑主键（附带 `gen` 防 ABA）；`row` 是随紧凑化变化的密排物理行号。原 `Entity` |
| **Base Column（基表可写列）** | `useState<T>` 声明的可写状态列，含当前列 `curr`、写暂存列 `staging`（`__next`）及按需分配的旧值列 `prev` |
| **View Column（物化视图列）** | `useMemo<T>` 声明的纯派生列，由算子按依赖增量维护，无 `staging` 列，按需分配 `prev` 列 |
| **Trigger（行级触发器）** | `useEffect(fn, deps)` 声明的显式依赖副作用，仅当指定依赖列产生 $\Delta$ 时对受影响行触发 |
| **Operator（增量数据流算子）** | 编译期按固定拓扑（BFS）切分的表级算子，消费来源表的 $\Delta$，更新物化视图列与触发器。原 `System` |
| **Sink（外部输出汇聚器）** | 流计算图的终端投影（DOM / Canvas / WebGL 等宿主），在逻辑收敛后一次性同步外部状态。原 `Host` |

### 1.2 热路径与冷路径的分层原则

Levia v2 刻意区分**热路径（每帧高频执行）**与**冷/边界路径（收敛收尾与增删销毁）**，不做无谓的过度抽象：

```text
┌──────────────────────────────────────────────────────────────────────┐
│  热路径：100% 纯内存列式流数据库操作（SoA 零 GC 版 Mini-DBSP）            │
│                                                                      │
│  外部写入 / Trigger 写入                                               │
│    ├── UPDATE (setX / setX(fn))    ──► 写入 staging 列 + 标脏位图/脏行  │
│    └── INSERT / DELETE / TRUNCATE  ──► 写入表行变更日志 (Command Log)   │
│                                                                      │
│  Microtask Step K (单次逻辑步进，不阻塞调用栈):                         │
│    1. commitStaging()     提交基列 UPDATE，产出列脏位图 & 脏行向量       │
│    2. applyRowMutations() 提交行 INSERT / DELETE / TRUNCATE (Δ+ / Δ-) │
│    3. propagateDelta()    沿固定 DAG 执行全部 Operator（L1+L2 增量传播）│
│    4. 若本轮产生新写入 (pending === true) -> queueMicrotask(Step K+1)  │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ 收敛至不动点 (pending === false)
                                   ▼
┌──────────────────────────────────────────────────────────────────────┐
│  收尾路径：收敛后在当前微任务末尾统一执行一次（冷路径/外部 I/O 边界）     │
│                                                                      │
│    5. flushSinks()        beginCommit -> 终值去重同步宿主 -> endCommit │
│    6. runRowFinalizers()  按 LIFO 逆序执行已退出分支及待删行的资源释放  │
│    7. compactTables()     对 DELETING 行执行 Swap-Delete 物理紧凑化     │
└──────────────────────────────────────────────────────────────────────┘
```

- **热路径（步骤 1–3）**：追求极致的数据库增量效率与 V8 TurboFan 单态编译友好——零对象分配、零 GC、支持 $O(1)$ 列级跳过（L1）与 $O(|\Delta|)$ 行级增量扫描（L2）。
- **收尾路径（步骤 5–7）**：不强行套重型 Z-Set 索引；通过极轻量的表级标志（`hasLifecycle`、`hasSinkDirty`）保证无变更轮次 $O(1)$ 跳过，同时通过 `__committed` 终值去重彻底消除中间态与往返归位的冗余外部 I/O。

---

## 2. 前端声明式语言契约与流调度语义

### 2.1 正交类型系统：标量类型与响应式解耦

Levia 将**列数据类型**与**响应式列引用**彻底正交分离：

- **标准标量类型（主推）**：直接使用 TypeScript 原生基础类型 `number`（底层 `Float64Array`，契合 V8 原生 IEEE-754 算术零转换）、`boolean`（底层 `Uint8Array`）与 `string`（底层预填充单态 `string[]`）；它们仅描述列存储类型，不暗示响应式。针对内存紧缺或 GPU 缓冲场景的紧凑定宽类型详见 [8.2 紧凑定宽标量类型](#82-紧凑定宽标量类型内存紧缺--gpu-场景备用)。
- **响应式列引用与数据源**：用唯一 `__leviaReactive` 标记区分列指针与普通 JS 值。

| 类别 | 类型示例 | 底层含义 | Memo 自动收集 | 可作为 Effect 依赖 | 读写权限 |
| --- | --- | --- | --- | --- | --- |
| 顶层状态 | `const [x, setX] = useState<number>(0)` | 基表可写列（`Reactive<number>` + 零闭包 `StateSetter<number>`） | 是 | 是 | `x` 只读；通过 `setX(val)` / `setX((staged) => ...)` 写暂存列 |
| 只读响应式引用 | `useMemo<number>` 返回值、prop `Reactive<number>` | 指向某表某列的只读指针 | 是 | 是 | 只读 |
| 普通 / 冻结值 | 裸 `number`、`boolean`、`string`、对象、函数 | 挂载时一次性赋值冻结 | 否 | 否 | 普通 JS 语义，不进入增量依赖图 |

### 2.2 当前快照与写前暂存（`useState` 零闭包写入）

`const [x, setX] = useState<T>(init)` 初始化行时，将该基列的 `curr`、`staging`（`__next`）和 `prev`（若已分配）全部设为经过定宽转换的初值。此后对同一存活行遵守双缓冲隔离语义：

- **`x` 是本轮已提交的当前快照**，在同一逻辑步进内保持一致；始终只读，禁止直接赋值 `x = ...`。
- **`setX(...)` 写入下一轮的写前暂存区（Staging）**。仅允许在外部异步回调（含 `useResource` 内部注册的异步回调）、事件回调、Props 回调和 `useEffect` 触发器中调用；普通主函数初始化语句、`useMemo` 视图计算、模板求值和 `useResource.dispose` 严禁调用。
- **直接写入 vs 增量叠加**：`setX(nextVal)` 以当前快照计算并覆写暂存列；`setX((staged) => ...)` 读取最新暂存值做增量叠加。
- **零闭包透传 & 按需稳定引用**：直接调用 `setX(...)` 以及跨任意层级组件 / `<List>` / `Context` 透传 `setX` 均在编译期零闭包直接展开（0 IIFE、0 中间列）；仅当 `setX` 逃逸为外部值（如 `addEventListener("x", setX)`）时，才在 `useState` 初始化处按需分配一次 `__setter_*` 缓存列，保证整个组件生命周期内 `setX === setX` 严格成立（支持 `useResource` 的 `create` / `dispose` 配对解绑）。`setX` 不能放入 `useEffect` 依赖数组。

### 2.3 收敛微任务流调度（Fixed-Point Convergence）

**任何时刻调用 `setX(...)` 或提交行变更命令，都在下一次逻辑步进开始时提交。** 每个逻辑步进运行在独立的 microtask 中，避免卡死主线程调用栈；仅当某轮步进结束后 `pending === false`（所有级联 Trigger 均已收敛至不动点）时，在当前微任务末尾统一执行一次收尾阶段（`flushSinks -> runRowFinalizers -> compactTables`）。

- **无限循环保护**：连续未收敛步进超过上限（默认 `MAX_CONVERGE_PASSES = 100`）时中止并抛出明确异常。
- **零帧延迟**：所有逻辑步进与最终 Sink 提交均在同一帧的微任务排空阶段完成，赶在浏览器当帧 Paint 之前上屏。
- **同步调试接口**：
  - `flush()`：同步驱动逻辑步进直至收敛并完成 Sink 提交；
  - `flushPass()`：仅执行单个逻辑步进（仅在收敛时触发 Sink 提交），供单步观测测试使用。

#### 2.3.1 多步进收敛示例

```tsx
useEffect(() => {
  console.log(y);   // 9
  setY(y + 1);
  console.log(y);   // 9（本轮已提交快照不变）
}, [x]);

return <host y={y} />;
```

| 时点 | `col_y_prev` | `col_y` | `col_y_staging` | Sink (`host.y`) |
| --- | ---: | ---: | ---: | ---: |
| Step N `commitStaging()` 后 | 9 | 9 | 9 | 9 |
| Step N `propagateDelta()` 结束（`pending = true`，让出至下一微任务） | 9 | 9 | 10 | 9（未提交） |
| Step N+1 `commitStaging()` 后 | 9 | 10 | 10 | 9 |
| Step N+1 收敛并执行 `flushSinks()` 后 | 9 | 10 | 10 | 10 |

整个收敛周期仅执行 1 对 `beginCommit / endCommit`；若跨步进发生 `1 → 2 → 1` 往返归位，终值等于 `__committed`，外部 Sink 调用次数为 **0**。

### 2.4 动态表行事务：`useList<T>()` 与 `ListController<T>`

`useList<T>(initialItems?)` 声明受管子表的初始结构与行变更控制器 `ListController<T>`。`T` 为定长标量结构体（字段支持 `number` / `boolean` / `string` 及紧凑定宽类型，创建即冻结，不分配 `prev` 列，不可作为 `Reactive<T>` 或 `useEffect` 依赖）；框架自动为每行分配唯一递增主键 `readonly id: number`（禁止在 `T` 中手工声明 `id`）。`<List of={list}>{(item, index) => ...}</List>` 中 `item.id` 为行主键，`index` 为响应式实时逻辑位置。

| 控制器方法 | 对应数据库行操作 | 同步行为 | 下一逻辑步进 `applyRowMutations()` 效果 |
| --- | --- | --- | --- |
| `list.add(value)` | `INSERT` | 校验并记录初值，返回稳定主键 `number` | 分配新物理行并标为 `INSERTED (1)` |
| `list.remove(id)` | `DELETE` | 记录待删主键 | 将存活行标为 `DELETING (3)` |
| `list.swap(a, b)` | `SWAP` | 记录逻辑位置交换 | 交换两行的逻辑顺序（$O(1)$ 同步 `index` 列与宿主顺序） |
| `list.clear()` | `TRUNCATE` | 记录清空操作 | 将当前全部存活行标为 `DELETING (3)` |

- `ListController` 仅负责行的结构生命周期（增 / 删 / 换位 / 清空），**严禁从外部修改子行内部状态**；子行可变状态必须由子组件自身通过 `useState` 与 `useEffect` 声明和驱动。
- 普通主函数初始化语句与 `useResource.dispose` 中禁止调用 `add / remove / swap / clear`。
- 同批次内先 `INSERT` 后 `DELETE` 的行在应用命令阶段直接抵消，既不触发 `init` 也不执行 `useResource` 的 `create / dispose`。
- `list.remove` 绑定所属表控制器，所有子行共享同一函数引用，无需按行分配闭包。

---

## 3. 列式存储引擎与 Mini-DBSP 增量算法

本节定义 Levia v2 的核心数据库引擎。它吸收 **PostgreSQL 列脏位图**、**DuckDB Selection Vector** 与 **DBSP 增量微分法则** 的精华，同时彻底砍掉分布式多维时间戳、LSM 历史树与元组对象装箱，形成 **SoA 零 GC 版 Mini-DBSP**。

### 3.1 `Table` 的列式存储布局

每张 `Table` 由若干等长 `TypedArray`（及少量引用列）构成，同一逻辑行在所有列中共享相同的物理行号 `row`：

| 列类别 | 分配条件 | 列集合 | 说明 |
| --- | --- | --- | --- |
| 系统控制列 | 每张表必配 | `__state: u8` | 行状态机：`1 = INSERTED`，`2 = ACTIVE`，`3 = DELETING` |
| 外键与初始字段列 | 仅子表（`<List>`） | `__parentId: u32`, `__listItemId: u32`, `__item_*: Scalar` | `__item_*` 为冻结初值，不配 `prev` 列 |
| 基表可写列（`useState`） | 按声明 | `col`, `col__next`, 按需 `col__prev` | 仅当被任意 View / Trigger / `<If>` / Sink 订阅时才分配 `col__prev` |
| 物化视图列（`useMemo`） | 按声明 | `col`, 按需 `col__prev` | 无 `staging` 列；仅被下游订阅时才分配 `col__prev` |
| 分支状态与代际列（`<If>`） | 按声明 | `__ifN: u8`, `__ifN__prev: u8`, `__ifN_gen_1/2: u32` | 支撑内联条件分支的代际隔离 |
| 外部资源句柄列（`useResource`） | 按声明 | `res: ref` | 仅存原生资源句柄本身；**零每行 cleanup 闭包分配**，卸载时直接内联执行 `dispose(cols.res[__r])` |
| Sink 脏位与终值列 | 仅存在动态 Sink prop 的表 | `__sinkDirtyW: u8/u32`, `hostK__cP: Scalar/ref` | 无动态 Sink 绑定的表（如纯 Canvas 粒子表）**零分配、零代码** |

### 3.2 L1 增量过滤：表级修改列位图（Modified Column Bitmap）

借鉴 PostgreSQL `UPDATE OF col` 的修改列位图（`Bitmapset`）与 DBSP 的 $\Delta / z^{-1}$ 概念，按**列（$K$）**而非按行（$N$）追踪变更，与表内行数完全无关：

#### 3.2.1 原理：3 组列位图 + V8 Smi 实现细节

- 编译期为每张表的每个**基表可写列**与每个**被订阅的物化视图列**分配统一且固定的列位索引。
- **JS/V8 工程实现**：C++/Rust 数据库通常用 `uint64_t`（64-bit/word）；在 JS/V8 中，为了避开 32 位有符号整数的符号位（`1 << 31`）并始终落在 V8 指针压缩下的正数 Smi 寄存器范围内（绝不退化为堆对象 `HeapNumber`），每字采用 **30 bits**（`0..29`）。绝大多数表仅需 1 个整数变量，超过 30 列自动扩展为多字 `w0, w1, ...`。

每张表仅维护 **3 组**轻量整数位图（与流数据库 Staging → Delta → Delay $z^{-1}$ 一一对应）：
- `stagedColMask`：暂存区中被 `UPDATE` 写过的基列位图；
- `deltaColMask`：本步进产生 $\Delta$ 的列位图（提交的基列 + 同步进变化的物化视图列）；
- `prevDeltaColMask`：上一步进产生 $\Delta$ 的列位图（基列与视图列统一合并，用于本步进推进 $z^{-1}$ 延迟列 `prev`，防止跨步进脏残留）。

#### 3.2.2 写入点 $O(1)$ 标脏

因单向数据流禁止透传 `StateSetter<T>`，全程序写入基列暂存区的入口仅有两处：
1. **外部写入函数（`T_set_x` / `T_update_x`）**：写 `col__next[row]` 后执行 `T_stagedColMask0 |= BIT_X;`；
2. **Trigger 内联写入**：循环内累加寄存器局部变量 `__sm0 |= BIT_X;`，循环结束合并一次 `if (__sm0 !== 0) T_stagedColMask0 |= __sm0;`。

#### 3.2.3 `commitStaging()` 精准提交与 $O(1)$ 跳过

每步进开始时，各表独立执行：

```js
const sm0 = T_stagedColMask0;
T_stagedColMask0 = 0;
const sync0 = T_prevDeltaColMask0 & SUBSCRIBED_COL_MASK0;
T_deltaColMask0 = sm0;
T_prevDeltaColMask0 = sm0;

// 本轮无写入 AND 上轮无被订阅列需同步 prev -> O(1) 跳过整张表！
if ((sm0 | sync0) === 0) return;
```

进入后，**只搬运 `sm0` 中被写过的基列**，以及**只同步 `sync0 & ~sm0` 中上轮变过且本轮未写的被订阅列 `prev = curr`**（涵盖基列与视图列，确保即使上游算子本步进被跳过，下游依然读到已同步的 `prev`），未触碰的列零内存读写。

#### 3.2.4 `Operator` 入口 $O(1)$ 跳过与同 Pass 视图传播

编译期为每个 `Operator` 静态汇总它所有依赖来源表（祖先表与本表）的列位掩码常量 `OP_DEP_MASK`（涵盖全部 `useMemo`、`useEffect`、`<If>` 条件和动态 Sink 绑定）。算子入口统一守卫：

```js
if (
  !T_hasLifecycle &&
  (Src0_deltaColMask0 & OP_DEP_MASK_SRC0) === 0 &&
  (T_deltaColMask0 & OP_DEP_MASK_SELF) === 0
) return;
```

- 只要表有行增删/分支生命周期（`T_hasLifecycle`）或任意一个依赖列点亮，即放行；
- 算子内某被订阅的物化视图列（`useMemo`）重算后若新值与 `prev` 不同，循环内累加 `__vm0 |= VIEW_BIT`，循环结束后合并进 `T_deltaColMask0 |= __vm0; T_prevDeltaColMask0 |= __vm0;`，**同 Pass 立即唤醒下游算子**，并在下一步进自动同步其 `prev`。

### 3.3 L1+ 自适应稀疏位图派发（`w & -w` + `clz32` Jump Table）

当静态组件大量内联到同一张宽表（例如 100 列、200 个 hooks）且每轮仅有极少数列变动时，即使 L1 已避免无关列的内存读写，平铺的线性 `if ((mask & BIT) !== 0)` 仍会产生 $O(K)$ 与 $O(H)$ 的判断遍历。

借鉴数据库位图迭代器（如 PostgreSQL `bms_next_member`）与 V8 底层硬件指令特性，编译器在**宽表 / 宽算子**上自动启用基于 `lowbit (w & -w)` 与 `31 - Math.clz32(bit)`（V8 直接编为单条硬件指令 `lzcnt / clz`，连续 `0..29` 的 `switch` 编为 $O(1)$ Jump Table）的稀疏派发；而窄表 / 窄算子（如粒子表）继续保持极简平铺 `if`，实现两全其美。

#### 3.3.1 列维：`commitStaging()` 稀疏列跳转

当表的列数达到编译期阈值（如 $\ge 8$ 列）时，对每个非零 30-bit word 使用置位 bit 迭代：

```js
let __w = __sm0 | __sync0;
while (__w !== 0) {
  const __bit = __w & -__w;
  __w ^= __bit;
  switch (31 - Math.clz32(__bit)) {
    case 0: /* 仅提交/同步 c0 */ break;
    case 1: /* 仅提交/同步 c1 */ break;
    ...
  }
}
```

- 100 列改 1 列时，外层跳过 3 个全零 word，在非零 word 中仅循环 **1 次**直接跳转至该列，其余 99 列零检查；
- 编译器将单列行遍历体抽为独立 helper，使外层列跳转与后续 L2 行向量（全表 vs `dirtyRows`）完全解耦、零返工。

#### 3.3.2 Hook 维：`Operator` 稳态路径两阶段位图派发（Column Bitset → Hook Bitset）

稳态路径采用**列式算子执行模型（Hook 在外、Row 在内）**：外层按 Hook 组（经同依赖融合后的微型算子）门控/派发，内层对受影响行执行极简紧密的列式循环。

直接按“列 bit”派发 Hook 会面临**多对多重复执行**与**拓扑顺序倒置（Glitch）**问题。因此对满足阈值（如 $\ge 12$ 个可调度步骤组）的宽算子，在其**稳态热路径（`!hasLifecycle` 且无分支切换）**的外层采用两阶段位图派发（每轮仅执行一次，而非每行执行）：

1. 编译期先对同 guard 的稳态步骤执行**同依赖融合与安全重排**（见 3.6），将合并后的步骤组按拓扑顺序编号 `0..G-1`（按 30-bit Smi 切分为 `hm0..hmK`），并为每个依赖列预计算静态下游步骤组掩码常量。
2. **阶段 A（按变更列反向激活步骤组位图，复杂度 $O(\Delta_{\text{col}})$）**：对非零来源 `deltaColMask` 执行 `w & -w` + `clz32` Jump Table，将命中列的静态下游掩码按位 OR 合并进 `hm0..hmK`——天然去重，同一步骤组绝不重复执行。
3. **阶段 B（按步骤组顺序扫描执行，复杂度 $O(\Delta_{\text{group}})$）**：按 `hm0 → hmK` 顺序、每字内以 `w & -w` 从低 bit 到高 bit 迭代 `switch (31 - Math.clz32(hbit))`，直接进入对应步骤组的内层紧凑行循环：
   - **100% 严格保序**：步骤组编号满足拓扑序，从低到高扫描绝无 Glitch；
   - **同 Pass 物化视图级联**：若某 `useMemo` 组循环结束后有任意行的值发生变化（`__vm !== 0`），直接将其静态下游掩码 OR 进对应的 `hm`（下游编号必然大于当前编号），本轮外层循环扫到更高位时自动触发；
   - **与生命周期轴 / 行轴正交**：仅作用于 M2 拆出的稳态路径；对于多行宽表，与 M4 的 L2 脏行向量按步骤组粒度精确叠加（仅依赖本表列的组走 `dirtyRows`，依赖父表变更列的组走全表扫描）；对于单行宽表无需 L2 即可独立获得 $O(\Delta_{\text{col}} + \Delta_{\text{group}})$ 极速。

### 3.4 L2 增量过滤：自适应脏行向量（Selection Vector）与 DBSP 微分法则

L1 与 L1+ 解决了「无变更 / 无关列 / 宽表无关 Hook」的跳过；当一张 $N = 10,000$ 行的表里**只有极少数行（如 1 行）发生局部更新**时，L2 进一步将行扫描复杂度从 $O(N)$ 降至 $O(|\Delta|)$。

#### 3.4.1 Mini-DBSP 的 Join 微分法则

对于关联父表 $P$ 与子表 $C$ 的算子，增量输出严格遵循 DBSP Join 微分方程：

$$\Delta(P \bowtie C) = (\Delta P \bowtie C) \cup (P \bowtie \Delta C)$$

- **场景 A（零变更）**：$\Delta P = \emptyset$ 且 $\Delta C = \emptyset$ → **L1 直接 $O(1)$ 跳过**。
- **场景 B（稀疏行变更）**：$\Delta P = \emptyset$，且本表无批量行增删，仅极少数子行变脏（$0 < |\Delta C| < \text{threshold}$，如阈值 `count >>> 3`）→ **走 Selection Vector 增量路径**，只遍历脏行集合 `deltaRows[0..deltaCount]`，复杂度 **$O(|\Delta C|)$**（1 万行表改 1 行 = 只算 1 行！）。
- **场景 C（批量变更 / 父列广播）**：$\Delta P \neq \emptyset$（如全局 `tick` 推动 5 万粒子）或 $|\Delta C| \ge \text{threshold}$ → **自动退化为密排全表顺序扫描**（`for (let r = 0; r < count; r++)`），零行号收集开销，吃满 CPU 硬件预取与 TurboFan 连续带宽。

#### 3.4.2 零 GC 预分配脏行向量设计

每张动态子表（`isLoop`）维护一个按需复用、零对象分配的 Selection Vector：

- `dirtyRows: Uint32Array`（容量随表容量同步扩容，复用不重建）
- `dirtyRowMark: Uint8Array`（按物理行号去重，避免同一行同轮多次写入重复入队）
- `dirtyCount: number`（当前记录的脏行数）
- `dirtyAll: boolean`（超过阈值或全表循环写入时置 `true`，停止追加行号）

关键约束与安全不变量：
1. **外部点写（`T_set_x` / `T_update_x`）**：若 `!dirtyAll`，检查 `dirtyRowMark[row] === 0`，在 `dirtyCount < (count >>> 3)` 时写入 `dirtyRows[dirtyCount++] = row; dirtyRowMark[row] = 1;`，超阈值立即置 `dirtyAll = true`。
2. **批量热循环写（`Operator` 内联写）**：当循环处于全表扫描模式时，直接设 `dirtyAll = true`，**绝不往 `dirtyRows` 塞 5 万个行号**，确保批量吞吐零退化。
3. **跨步进 `prev` 同步**：`commitStaging()` 同样复用 `prevDirtyRows`（上一步进的脏行集），只同步上一步进真正改动过的那几行的 `prev = curr`，避免为了同步 `prev` 又退化回全表扫！
4. **物理紧凑化安全**：Swap-Delete（`compactTables()`）仅在收敛末尾执行，此时所有步进的 `dirtyCount` 已归零并清空标记，不存在物理行号漂移导致的脏行号失效问题。

### 3.5 物理紧凑化（Swap-Delete + FreeList）与代际安全

每张动态表使用 **Swap-Delete + FreeList** 保持存活行 100% 密排连续：

| 数据结构 | 索引方式 | 尾行补位（Swap-Delete）行为 |
| --- | --- | --- |
| 业务列与控制列 | 物理行号 `row` | 尾行值覆盖待删行 |
| `rowToId` | 物理行号 `row` | 尾行主键覆盖待删行 |
| `idToRow` | 稳定主键 `id` | 更新补位主键的行号，待删主键置 `-1` |
| `alive` | 稳定主键 `id` | 待删主键置 `0` |
| `gen` | 稳定主键 `id` | 待删主键 `gen[id]++`，永不归零 |
| `freeList` | 主键栈 | 回收待删 `id`，后续 `alloc()` 优先复用 |

**代际隔离规则**：
- 异步/事件回调捕获 `(id, myGen)`，写入前必须校验 `alive[id] !== 0 && gen[id] === myGen`。
- `<If>` 内联分支拥有独立的分支代际列 `gen_1 / gen_2`；分支退出那一刻在 `Operator` 内**立即递增分支代际**，旧回调当场失效，即使同一收敛周期内发生 `true → false → true` 翻转也绝不串扰。

### 3.6 热路径 JIT（V8 TurboFan）友好原则

1. **稳态列式算子拆分与同依赖融合**：
   - `Operator` 按 `!hasLifecycle && 无分支条件变更` 分出极简稳态路径——彻底去除 `col___state[__r]` 加载、`__st === 3` / `__st === 1` 判断与初始化/分支切换冷代码，并将循环结构由「行在外、Hook 在内」转为**「Hook 组在外、Row 在内」**的列式算子模型，使列位图门控完全移出内层行循环，无关冷 Hook 零污染热循环。
   - **同依赖融合与静态安全重排**：编译期将**相同依赖列集合且同 guard** 的相邻稳态步骤直接合并到同一个紧密行循环（甚至共享单次行级 `rowDiff` 判断），兼得 L1 Cache 复用与零冗余循环；对于非相邻的同依赖步骤，在严格满足**静态读写依赖分析**与**副作用安全边界**的前提下允许跨步骤聚拢融合：
     - 纯计算步骤（`useMemo`）与静态确认无外部副作用的纯列写入步骤，只要不违反读后写/写后读拓扑约束（不得跨过读取其产出列的下游步骤，也不得跨过其依赖的上游 `useMemo`），允许重排合并；
     - 含外部函数调用或外部对象写入的 `useEffect` 之间**保持源码相对顺序不跨彼此重排**，避免暗中改变 Canvas 绘制层级或外部 I/O 顺序。
2. **精确类型比较**：
   - 布尔、字符串（及紧凑定宽整数列，见 8.2）不存在 `NaN` 与 `-0`，差异比较统一使用原生 **`!==`**；
   - `number`（浮点 `f64`）及引用列严格保留 **`!Object.is(prev, curr)`**，确保 `NaN → NaN` 不误触发、`+0 ↔ -0` 准确触发。
3. **列引用提升与父行 CSE**：所有热循环内的 `Table.cols.xxx` 与 `Parent.idToRow` 统一提升至循环外局部变量；同一行内多次经由 `__parentId` 定位父行时做公共子表达式消除，仅查一次 `const __pRow = pIdToRow[parentId[__r]]`。

---

## 4. 行生命周期与算子执行语义

| 行为 | `INSERTED (1)`（挂载） | `ACTIVE (2)`（增量更新） | `DELETING (3)`（卸载） |
| --- | --- | --- | --- |
| 主函数纯初始化语句 | 执行（无外部副作用、可重入） | — | — |
| `useList` | 建立初始表控制器 | — | — |
| `useState` | 写入初始快照 | — | — |
| `useMemo`（视图列） | 无条件计算一次 | 按依赖增量重算 | — |
| `useEffect`（触发器） | 无条件执行一次 | 按依赖增量触发 | — |
| `useResource(create, dispose)` | 执行 `create()` 并存句柄 | — | Sink 移除后按 LIFO 内联执行 `dispose(res)` |

### 4.1 挂载、纯初始化契约与声明顺序

- **主函数无外部副作用（可重入契约）**：组件主函数体仅用于纯初值计算与声明表结构，**严禁在主函数体直接启动外部副作用**（如定时器、RAF、WebSocket、全局事件监听、GPU 资源分配）；一切长生命周期外部副作用必须收口至 `useResource(create, dispose)`。
  - 该契约既保证了开发期 HMR 安全重入，也让编译器在批量挂载（`mount` / `INSERTED`）时能够安全进行**常量列式批量填充**与**死局部变量消除（省去多余 `__static_*` 列）**。
- `init` 按源码声明顺序同步交错执行纯初始化语句、`useState`、`useResource.create`、`useMemo` 与 `useEffect`。
- 禁止 Hook 读取同一组件中声明在其后的变量。
- **挂载与更新互斥**：同一逻辑步进内，新插入的行（或新进入的 `<If>` 分支）只执行 `init`，即使父表依赖列在本轮刚变化，也不会重复执行 `update`。

### 4.2 物化视图（`useMemo`）与行级触发器（`useEffect`）

- **`useMemo<T>(fn)`**：仅接受 1 个纯计算函数；编译器沿词法作用域与同步调用链静态追踪响应式列依赖，在依赖的 `useState`、`Reactive<T>` prop 或上游 `Memo` 处停止（上游 `Memo` 结果未变时，下游跳过重算）。严禁直接或间接调用 state setter 或列表写方法。
- **`useEffect(fn, [deps])`**：必须显式提供非空依赖数组，TS 类型约束为 `readonly [AnyReactive, ...AnyReactive[]]`；仅列入数组的列变化才会触发。函数体内读取其他列不会隐式增加依赖。

### 4.3 外部资源与生命周期释放（`useResource`）

Levia 统一由 **`useResource<T>(create, dispose)`** 管理一切外部资源的创建与销毁（`dispose` 为必填参数，确保所有资源均有明确的释放契约）：

- **顶层声明**：禁止嵌套在条件或循环中；返回值 `T`（原生句柄，不经任何 `Proxy` 包装）存入本表只读 `ref` 列，供任意 `useEffect` / 事件回调直接使用；不需要句柄时（如 `RAF` / `setInterval`）可忽略返回值。
- **零闭包分配 + LIFO 逆序销毁**：编译期将 `dispose(res)` 直接内联到 `registerFinalizer` 中，**无需为每行分配 cleanup 闭包对象**；同一组件内多个 `useResource` 按**声明逆序（LIFO，后创建先销毁）**释放，确保存在依赖关系的外部资源（如 `gl → vbo`）安全销毁。
- **读写权限与安全约束**：
  - `create()` 内部注册的异步回调允许自由调用 state setter 与 `useList`（生产模式直连表写入零开销；开发模式经 HMR 持久化转发槽自动路由至最新模块表），但**禁止捕获并修改组件外层的普通可变 `let` 局部变量**；
  - `dispose(res)` 对所有状态和列表**只读**（沿同步调用链静态禁止调用 state setter 与列表写命令），直接读取收敛后的当前列值。
- **卸载与 `<If>` 分支退出**：
  - 确定本轮卸载的行（`DELETING (3)`）及其后代跳过本轮及后续未收敛步进的全部视图计算与触发器；
  - 内联 `<If>` 分支退出时立即递增分支代际，并将待移除 Sink 与待释放资源句柄推入待处理队列，保证同收敛周期内即使发生分支重入也不丢失释放；
  - 收敛末尾统一按顺序执行：`移除全部待删 Sink → 按 LIFO 执行待处理分支资源与 DELETING 行资源的 dispose → 物理紧凑化`。

---

## 5. 全程序编译管线与外部输出汇聚器（Sink）

### 5.1 算子拓扑切分与执行顺序

| 语法结构 | 独立 Table | 独立 Operator | 独立代际 |
| --- | --- | --- | --- |
| 静态子组件 | 否（内联进所在 Table） | 否 | 否 |
| `<If>` | 否（强制内联，绝不切分表） | 否 | 是（每分支独立代际列） |
| `<List>` | 是（建立子表 + `__parentId`） | 是（切分前后父算子） | 是（行级 `gen[id]`） |

- 静态兄弟与父子严格保持模板源码顺序；`<List>` 切分父算子为前后两段，保证 `Card1 → Panel → Card2` 的跨阶段顺序一致。
- 嵌套 `<List>` 按广度优先（BFS）生成固定算子数组（父表算子先于子表算子执行）；同一张子表内各物理行之间不承诺业务顺序。

### 5.2 外部输出汇聚器（Sink：`flushSinks`）

Sink 是流计算图与外部世界（DOM / Canvas / WebGL / 自定义 `HostAdapter`）的唯一边界，遵循**后端渲染无关**原则：

1. **渲染器级批次钩子**：每次收敛执行 `flushSinks()` 时，成对调用一次 `beginCommit()` 与 `endCommit()`。
2. **按需脏位与终值去重**：
   - 无动态 Sink prop 的表不分配任何脏位与提交列，稳态 $O(1)$ 跳过；
   - 有动态 Sink prop 的表在 `Operator` 中累计 `__sinkDirty` 位图与表级 `hasSinkDirty`，无变更轮次 $O(1)$ 跳过；
   - 真正提交时先清零脏位，再将终值与定宽 `__committed` 列比对，仅在终值确实改变时调用 `setHostProp`，彻底消除跨步进 `1 → 2 → 1` 归位与等值复合表达式的无效外部 I/O。
3. **有序宿主锚点**：需要维护兄弟顺序的宿主（如 DOM）通过静态后继锚点 `before` 插入新节点，物理行 Swap-Delete 无需移动未删除的宿主节点。

### 5.3 Props 单向数据流与冻结列

| Prop 类型 | 传入约束 | 编译策略 |
| --- | --- | --- |
| `Reactive<T>` | 仅允许直传 `useState<T>` 值、`useMemo<T>` 或透传的 `Reactive<T>`，且列类型必须一致 | 零拷贝编译期列指针，直接读取源表列 |
| `StateSetter<T>` | 允许透传至任意层级子组件 / `<List>` / `Context` | 编译期零闭包跨表写指针，直接调用点 O(1) 展开；逃逸为外部值时按需每行缓存一次 |
| 其他一切非 `Reactive<T>` 类型（含裸 `number`、`boolean`、`string`、`item.id`、`item.x`、函数、对象） | 任意合法表达式（含响应式值的挂载快照） | 挂载时冻结；若传入静态值/列表字段（含 `item.id`）零额外列；若传入响应式值且挂载后仍需读取，则按需分配 `__frozen_*` 静态列并在挂载/分支进入时快照一次 |

---

## 6. V2 演进路线图与 Benchmark 守门体系

为确保每一步优化**零回归、可量化、随时可验证**，Levia v2 按里程碑渐进落地；每个里程碑都必须先锁定边界测试，并通过多场景 Benchmark 前后对照：

### 6.1 里程碑计划

- **M0（已完成）— 正交类型系统 & 微任务收敛 Sink 提交**
  - 位宽与 `Reactive<T> / StateSetter<T> / ListController<T>` 正交解耦，非 `Reactive` prop 初始化冻结；
  - 微任务逐 Pass 逻辑收敛 + 收敛末尾单次 `flushSinks -> runRowFinalizers -> compactTables`；
  - `__hostDirty` + 定宽 `__committed` 终值去重 + `<If>` 即时退出队列 + 无限循环保护。
- **M1（已完成）— L1 修改列位图 + 整数 `!==` + 流数据库术语对齐**
  - 为每张表引入 3 组列位图 `stagedColMask / deltaColMask / prevDeltaColMask`（V8 Smi 30-bit/word）；
  - `commitStaging()` 按写入列精准提交与 $O(1)$ 整表跳过（统一同步基列与视图列的 $z^{-1}$ 延迟列 `prev`）；
  - `Operator` 入口按来源表依赖掩码 $O(1)$ 跳过 + 物化视图列同 Pass 传播；
  - 整数/布尔定宽列统一使用原生 `!==`（保留 `f32 / f64` 的 `Object.is`）；
  - Runtime API 与生成代码命名统一为流数据库术语（`createTable / registerStagingCommit / registerRowMutations / defineOperator / registerSink / registerFinalizer / registerCompact`）。
- **M2（已完成）— 稳态列式算子拆分（Steady-State Columnar Fast Path & Same-Dep Fusion）**
  - 将 `Operator` 按 `!hasLifecycle`（且本轮无 `<If>` 分支条件依赖变更）拆分为极简稳态路径与完整生命周期路径，消除稳态下的 `__state` 读取、`__id / __myGen` 冗余加载与大段初始化/分支冷代码；
  - 稳态路径采用**Hook 组在外、Row 在内**的列式算子循环，将列位图门控彻底移出内层行循环；
  - 编译期实现**同依赖步骤融合与静态读写安全重排**（相邻同依赖合并共享行级 diff；非相邻纯 `useMemo` 在满足读写拓扑约束下聚拢融合，含外部 I/O 的 `useEffect` 严格保相对顺序），为 M3 与 M4 提供零返工的稳态骨架。
- **M3（已完成）— 自适应稀疏位图派发（Sparse Bitset Dispatch：`w & -w` + `clz32` Jump Table）**
  - 对宽表（列数 $\ge$ 阈值）在 `commitStaging()` 中自动启用 `w & -w` + `31 - Math.clz32(bit)` 跳转表，实现 $O(\Delta_{\text{col}})$ 精准列提交，并抽取单列提交 helper 为 M4 预留内层接口；
  - 对宽算子（融合后步骤组数 $\ge$ 阈值）在 M2 稳态列式路径外层自动启用两阶段 `Column Bitset → Hook Bitset` 派发，实现 $O(\Delta_{\text{col}} + \Delta_{\text{group}})$ 零重复、严格保序、支持同 Pass `useMemo` 级联的稀疏执行；窄表/窄算子保持平铺 `if` 零退化。
- **M4（已完成）— L2 自适应脏行向量（Selection Vector，完整 Mini-DBSP）**
  - 为动态子表引入预分配复用 `Uint32Array` 脏行向量 `RowSelection`（`stagedSel` / `deltaSel` Ping-Pong 双缓冲与 `sinkSel`）+ `marks` $O(|\Delta|)$ 清零 + 自适应阈值切换（`> count >>> 3` 自动退化 `all = true`）；
  - 复用 M2/M3 抽出的单列提交与稳态步骤组逻辑，按每个步骤组的依赖独立选择内层行遍历循环（全表扫描 vs `deltaSel`），落地 DBSP Join 微分法则 $\Delta(P \bowtie C) = (\Delta P \bowtie C) \cup (P \bowtie \Delta C)$，同时通过 `registerCompact` Swap-Delete 兜底 `markAll()` 免疫物理行号漂移；
  - 100,000 行大表局部单行修改及 2-Pass 局部级联跃升至真 $O(1)$（**200× ~ 246×** 加速），50,000 粒子全表更新自动走密排顺序扫描，零退化。
- **M5（探索阶段）— 增量聚合视图与多父级索引**
  - 探索基于 `prev / curr` 差分的 $O(1)$ 列表聚合原语（如 `sum` / `count`）与多父级嵌套表的轻量 `parentId` 索引，使父表局部单行变更时也无需扫描其他父行名下的子行。

### 6.2 多场景 Benchmark 守门套件

每次里程碑落地前后，均在同一套基准脚本上记录 `avg / p50 / p99`、`setHostProp` 次数与 `beginCommit` 次数，**要求核心场景显著提速、其他任何场景无不可接受退化**：

| 场景编号 | 基准模型 | 检验的核心能力 |
| --- | --- | --- |
| **S1** | 50,000 粒子稳态（无动态 Sink，2-Pass） | 密排 SoA 吞吐、M1 消除 Pass 1 Swap 与 Pass 2 Operator 白扫、M2 稳态热循环收益 |
| **S2** | 50,000 行有动态 Sink，仅更新未绑定内部状态 | `hasSinkDirty` 与 L1 列脏位图跳过无关阶段 |
| **S3** | 20,000 行有动态 Sink，2-Pass 级联 (`a → b`) | 收敛合并单次 Sink 提交与多 Pass 吞吐 |
| **S4** | 20,000 行有动态 Sink，跨 Pass `1 → 2 → 1` 往返 | `__committed` 终值去重（目标 `0` 次 `setHostProp`） |
| **S5** | 20,000 行有动态 Sink，1-Pass 全量直接更新 | 单 Pass 防退化哨兵（检验 `!==` 与稳态路径无额外负担） |
| **S6** | 无 `<List>` 的 40 列单行大表，仅改 1 列（2,000 次/iter） | M1 按列跳过 + M3 列维 `clz32` 跳转表收益 |
| **S7 / S7b** | 100,000 行大表，每轮仅修改其中 **1 行**（直接更新 / 2-Pass 局部级联） | **M4（L2 Selection Vector）核心验金石**：从 $O(N)$ 跃升至真 $O(1)$（200× ~ 277×） |
| **S8** | 无 `<List>` 的 **100 列 + 200 hooks** 单行宽表，仅改 1 列（2,000 次/iter） | **M3（自适应稀疏位图派发）核心验金石**：检验 $O(\Delta_{\text{col}} + \Delta_{\text{hook}})$ 相对线性扫的收益 |
| **S9** | 50,000 行 `<List>` 混合表（3 个高频 `[tick]` Hook 与 20 个低频冷 Hook 交错），仅改 `tick` | **M2（稳态列式算子化 + 非相邻同依赖融合）核心验金石**：检验冷 Hook 踢出热循环与同依赖融合收益 |

---

## 7. 工程化与开发者体验架构（DX / Source Map / Vite 插件 / 保状态真 HMR）

在核心引擎（M0–M4）验收后，Levia v2 的工程化目标是让开发者**只需安装一个 Vite 插件（`@levia/vite-plugin`）即可开箱即用**，在开发模式下拥有原文件级断点调试、精确报错定位和**真正保留状态的 HMR**，同时在生产构建中保持 **0 额外开销**。

### 7.1 三大核心底座原则

1. **结构化代码发射器（`CodeEmitter` + `@jridgewell/gen-mapping`）取代裸 `lines.push`**
   - Levia 是全程序重组编译器（非原地局部替换），不适合 `magic-string`，也不必引入重型 Babel AST Builder；
   - 采用轻量级分槽段 `CodeEmitter`（独立段：`imports` / `prelude` / `tables` / `operators` / `sinks` / `mount` / `hmr`）并在单次线性序列化时同步写入 `@jridgewell/gen-mapping`，**彻底消灭事后正则插行导致的 Source Map 行列号漂移**；
   - 将巨型 `program.ts` 沿编译阶段拆分为 `flatten.ts`（展平与表/段规划）→ `optimize.ts`（L1/M2/M3/M4 静态优化规划）→ `emit.ts`（代码与 Source Map 发射），清理历史废弃 `codegen.ts`。
2. **全量 `SourceLoc` 与 Dev/Prod 编译分离（`CompileOptions`）**
   - 利用 `oxc-parser` 字节偏移在 `parse.ts` 为全部 IR 节点记录 `{ file, line, column }`，同时支撑**多行精确 Source Map**（支持跨模块 `compileProject`）与带行列号的 **`LeviaCompileError`**（直接对接 Vite Error Overlay）；
   - 通过 `CompileOptions { dev?: boolean; sourcemap?: boolean }` 严格隔离开发增强与生产输出：生产模式 `dev: false` 零调试代码、零性能退化；开发模式 `dev: true` 启用语义化列变量名、具名算子函数、可读变量观测与 HMR 状态快照钩子。
3. **全程序编译 × Vite 模块图与全维度保活真 HMR（数据 + DOM + 外部资源）**
   - **组件图编译 + 原生 ESM 共存 + 按文件 IR 缓存**：插件识别 Levia 入口并执行整图编译，按文件哈希缓存 `parseSource` IR 加速重编；将所有被内联的子组件通过 `addWatchFile` 登记进 Vite 监听图，并维护反向依赖索引（`childFile → rootEntries`）；普通工具模块（`utils.ts`、第三方库）继续走原生 Vite ESM；
   - **四层协同保活（同一 JS tick 同步完成、无白屏闪烁、Dev/Prod 共用单一编译器）**：
     1. **主函数纯重入**：组件主函数无外部副作用，新模块可安全重跑全部纯初始化语句；
     2. **数据状态 100% 保留（`__levia_snapshot / __levia_hydrate`）**：按稳定语义键（组件路径 + 变量名 + 位宽）与 `useList` 当前项快照全部 `useState` 基列与动态子表每行（按 `item.id` 索引）的局部 `useState` 值存入 `import.meta.hot.data`，新模块挂载时同名同位宽直接回填（增删/重排 Hook 也不丢状态）；
     3. **外部重资源不断连（`useResource` 传递指纹 + Dev 持久化转发槽）**：编译期为每个 `useResource` 计算传递指纹 `createHash`（涵盖 `create` 源码、其调用的组件内辅助函数源码及上游依赖 `useResource` 的指纹）；HMR 时若 `createHash` 未变则跳过 `dispose` 与 `create` 直接复用活句柄（WebSocket 不断连、GPU Buffer / 纹理不重传、RAF 不断帧），其内部异步回调对 state setter / `useList` 的写入在 `dev` 模式下经挂载于 `hot.data` 的持久化转发槽（按 `表语义键 + 行 itemId + 列名`）自动路由到新模块表；若 `createHash` 改变或资源被删除，则先按 LIFO 调用旧 `dispose` 释放再重建；
     4. **DOM 节点原地复用（Dev-only Sink 层 HMR Host 复用 & Props Diff 代理）**：平时运行时直通底层 `HostAdapter` 零开销；仅在 HMR 替换事务期间（`beginHmrSwap → snapshot → dispose → mount(hydrate) → endHmrSwap`）把旧宿主按 `(父宿主 + tag + 位置 / listItemId)` 收入复用池，新引擎 `createHost` 命中后原地复用真实旧 DOM 节点并仅派发净属性 Diff，彻底保住焦点、光标、局部 `scrollTop`、`video` 进度与 CSS 过渡，`endHmrSwap` 清理未被认领的残余旧节点。
   - **清晰边界**：非响应式普通 JS 局部变量不纳入状态保留；组件结构发生不兼容变更或恢复异常时自动安全回退重挂载。

### 7.2 按依赖顺序与优先级编排的工程化路线图（D1 → D4）

```text
D1 编译器底座重构 & Source Map ──► D2 useResource 收口 & Dev 调试 ──► D3 @levia/vite-plugin & 真 HMR ──► D4 进阶 DX 工具
```

| 阶段 & 优先级 | 名称 | 前置依赖 | 核心任务 | 验收标准 |
| --- | --- | --- | --- | --- |
| **D1（P0 · 底座）** | 编译器模块化 + `CodeEmitter` + `SourceLoc` + V3 Source Map | 无（当前最高优先级底座） | 1. 在 `ir.ts` / `parse.ts` 补全 `SourceLoc` 与 `LeviaCompileError`<br>2. 引入 `@jridgewell/gen-mapping`，实现分槽段 `CodeEmitter`（彻底消灭 `prelude` 事后正则插行）<br>3. 拆分 `program.ts` → `flatten.ts` / `optimize.ts` / `emit.ts`，清理废弃 `codegen.ts`<br>4. `compile()` / `compileProject()` 输出 `{ code, map }`（含跨文件映射） | • 全量单测（105+）与 S1–S9 Benchmark **零退化**<br>• 新增 Source Map 映射精度单测（生成行列号反查原文件/原行号准确）与 `LeviaCompileError` 行列单测 |
| **D2（P1 · 原语收敛与源码调试）** | `useResource` 生命周期原语 + 多行精细 Source Map + `dev` 模式 | 依赖 D1（拆分后的干净底座与 `CodeEmitter`） | 1. 实现 `useResource<T>(create, dispose)`（只读句柄列、零闭包内联 LIFO `dispose`、静态禁止捕获外层可变 `let` 与 `dispose` 只读检查），完成全套测试与 `particle-bench` 落地<br>2. 升级 `useEffect` / `useMemo` / `useResource` / 回调内多行语句逐行 Source Map 映射<br>3. 引入 `CompileOptions { dev, sourcemap }`：`dev: true` 启用语义化列名（`col_x`）、具名算子函数与可读变量调试观测；`dev: false` 保持零额外开销 | • `useResource` 零闭包释放与 LIFO 逆序测试全绿；`particle-bench` 迁至 `useResource` 无副作用主函数<br>• 浏览器 DevTools 可直接打开原 `.tsx` 在任意行打断点、单步、查看清晰 Call Stack 与变量值 |
| **D3（P1 · 开箱即用）** | `@levia/vite-plugin` 正式包 + 跨文件图 + 全维度保活真 HMR | 依赖 D1 + D2（`map`、`dev`、`useResource`、`LeviaCompileError`） | 1. 新建 `packages/vite-plugin`，一行 `plugins: [levia()]` 接管开发与构建全流程<br>2. 入口整图编译 + 按文件 IR 缓存 + 子组件 `addWatchFile` + `handleHotUpdate` 反向依赖联动<br>3. `dev` 模式落地四层保活 HMR：`__levia_snapshot / __levia_hydrate`、`useResource` 传递指纹复用与持久化转发槽、Sink 层 HMR Host 复用 & Props Diff 代理<br>4. 对接 Vite Error Overlay 精确定位编译错误；将 `examples/particle-bench` 迁移至 `@levia/vite-plugin` | • 修改子组件样式/逻辑保存后：页面不刷新、无闪烁、DOM 原地复用（焦点/光标/滚动条不丢）、`useState / useList` 状态保留、`useResource`（WebSocket / RAF / GPU 资源）不断连且回调无缝写新表<br>• 刻意触发编译契约错误时，浏览器弹出带原 `.tsx` 精确行列号的代码红框 |
| **D4（P2 · 进阶）** | DevTools 状态检查器与 HMR 边界增强 | 依赖 D3（`snapshot` 协议与插件） | 1. 轻量 `window.__LEVIA_DEVTOOLS__`（复用 `snapshot` 协议实时查看所有表行数、列值、资源句柄与算子触发次数）<br>2. HMR 异常自动安全回退与更细粒度的状态迁移提示 | • 零入侵开启/关闭，不影响生产构建 |

---

## 8. 杂项

### 8.1 增量暂存更新 `setX((staged) => ...)`

多个回调需在同一逻辑步进前对同一基列累加修改时，可调用 `setX((staged) => ...)`。调用时 `staged` 取当前暂存列 `col__next[row]` 的最新值，经定宽转换写回同一暂存列并置 `stagedColMask`（及 L2 脏行记录），在下一逻辑步进统一提交。

`useResource.dispose` 与 `useMemo` 中禁止调用 `setX(...)`。

| 每次回调语句（初值 0，同轮调 2 次） | 第 1 次后暂存值 | 第 2 次后暂存值 | 下一步进提交值 |
| --- | ---: | ---: | ---: |
| `setX(x + 1)` | 1 | 1 | 1 |
| `setX((staged) => staged + 1)` | 1 | 2 | 2 |

### 8.2 紧凑定宽标量类型（内存紧缺 / GPU 场景备用）

常规业务与 UI 场景统一主推 TypeScript 原生类型 `number`（`Float64Array`）、`boolean`（`Uint8Array`）与 `string`（单态 `string[]`）——在 V8 中 `Float64Array` 贴合 JS 原生双精度算术，吞吐往往优于 `Int32Array`。

仅当面临**海量行内存紧缺**（如十万级以上粒子/网格数据）或需要**直接对齐 WebGL / WebGPU TypedArray 缓冲**时，Levia 额外保留以下紧凑定宽标量类型作为备用（TS 层为原生 `boolean | number | bigint` 别名，编译器在 AST 层校验精确位宽名）：

| 类型名 | 底层存储 | 每行字节数 | 差异比较策略 |
| --- | --- | ---: | --- |
| `bool` | `Uint8Array` | 1 B | `!==` |
| `i8` / `u8` | `Int8Array` / `Uint8Array` | 1 B | `!==` |
| `i32` / `u32` | `Int32Array` / `Uint32Array` | 4 B | `!==` |
| `f32` / `f64` | `Float32Array` / `Float64Array` | 4 B / 8 B | `!Object.is(prev, curr)` |
| `i64` / `u64` | `BigInt64Array` / `BigUint64Array` | 8 B | `!==` |

- `Reactive<T>` 透传时要求精确位宽一致（例如 `useState<i32>` 不能传给 `Reactive<f32>` 或 `Reactive<number>`，但 `useState<f64>` 与 `useState<number>` 底层等价）。

### 8.3 极低优先级 TODO

- 编译期词法检查：禁止 Hook 读取同一组件中声明在其后的普通 JS 变量（响应式变量已由编译器拦截）。
