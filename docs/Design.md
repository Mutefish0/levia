# SoAR 核心设计

本文定义 SoAR 的目标语义。第 1–5 节说明程序应如何执行，第 6 节列出实现与验证工作。

## 1. 执行模型概览

SoAR 以整个 App 为编译单位，将声明式组件编译为固定的 System 数组和按列存储的 Archetype 表。组件体只在实例挂载时执行一次。后续更新由编译器生成的 Hook 和 Host 代码完成。

| 概念 | 职责 |
| --- | --- |
| Schedule | 一轮调度。先提交原子状态和列表变更，再执行 Hook，最后更新 Host |
| System | 编译期划分的一段执行代码。每轮按固定顺序调用一次，内部遍历对应的 Entity |
| Entity | 运行时的执行和存储单位。多个静态组件实例可以共享一个 Entity |
| Archetype | 保存同类 Entity 的表。每个 Entity 占一个槽位，多个 System 可以共享同一张表 |
| Host | 模板对应的宿主节点。Renderer 按宿主语义决定是否维护模板中的兄弟顺序 |

组件内的 Hook 按声明顺序执行。父组件先于子组件执行，同一模板内的不同声明位置保持顺序。同一个 `<For>` 的不同迭代实例之间不保证执行顺序。Host 排列独立于 Entity 执行顺序，见第 5.1 节。

## 2. 响应式值与调度

### 2.1 类型与读写权限

SoAR 将**存储位宽**与**响应式引用**正交分离：`bool`、`i8`、`u8`、`i32`、`u32`、`f32`、`f64`、`i64`、`u64` 仅描述定宽标量位宽，不暗示响应式；`Reactive<T>` 与 `Source<T>` 用唯一 `__soarReactive` 标记区分响应式列引用与普通 JS 值。编译器静态收集 Memo 依赖，Effect 依赖由开发者显式列出。

| 类别 | 类型示例 | Memo 自动收集 | 可作为 Effect 依赖 | 读写权限 |
| --- | --- | --- | --- | --- |
| 顶层数据源 | `useSource<i32>` 返回的 `Source<i32>` | 是 | 是 | `x` 只读，`x.next` 的权限见第 2.2 节 |
| 只读响应式值 | `useMemo<i32>` 返回值、响应式 prop `Reactive<i32>` | 是 | 是 | 只读，无 `.next` |
| 普通 / 冻结值 | 裸位宽类型 `i32` / `f32` / `bool`、普通 `number`、`string`、对象、函数 | 否 | 否 | 普通 JS 语义；作为 prop 时初始化冻结 |

### 2.2 当前值与暂存值

`useSource<T>(init)` 创建数据源时，当前值和暂存值都等于经过定宽转换的初值。此后，对同一存活实例的读取遵守以下规则。

- **`x` 是已提交的当前值。** 在下一次提交之前，Hook、事件处理函数和异步回调读取的 `x` 都保持一致。编译器禁止直接赋值 `x = ...`。
- **`x.next` 保存下一轮要提交的暂存值。** 只有外部异步回调、事件回调、父子组件间的 Props 回调和 `useEffect` 回调可以读写本地原子状态的 `.next`。普通初始化语句、Memo 计算、模板求值和 Cleanup 禁止读写 `.next`。在初始化时登记回调是允许的。

**对 `.next` 的赋值必须是独立语句。** 首次写入和后续写入都遵守此规则。编译器拒绝嵌入其他表达式的赋值，即使后续没有读取 `.next`。

| 写法 | 允许写入 | 原因 |
| --- | --- | --- |
| `x.next = tick > 0 ? 1 : 2;` | 是 | 条件表达式只负责计算右值 |
| `if (tick > 0) x.next = 1;` | 是 | 赋值是独立的分支语句，读取权限仅限该分支 |
| `tick > 0 && (x.next = 1);` | 否 | 赋值嵌在短路表达式中 |
| `tick > 0 ? (x.next = 1) : null;` | 否 | 赋值嵌在条件表达式中 |
| `foo(x.next = 1);` | 否 | 赋值用作函数实参 |

**首次独立赋值 `x.next = ...;` 在当前词法块中声明读取权限。** 写入时立即做定宽转换。赋值完成后，同一次回调调用中，当前块的后续语句及其嵌套块可以读取 `x.next`。嵌套回调和下一次调用都要重新取得读取权限。块级作用域只限制读取权限，所有写入仍更新同一个暂存值。

| 写入位置 | 后续读取位置 | 允许读取 |
| --- | --- | --- |
| 当前块 | 同一块或其内层块 | 是 |
| 仅在 `if` 分支内 | 分支结束后的外层块 | 否 |
| `if` 和 `else` 两个分支内各写一次 | 分支结束后的外层块 | 否 |
| 一个分支内写入，另一个分支提前 `return` | 分支结束后的外层块 | 否 |
| 外层回调 | 嵌套回调内首次写入前 | 否 |

上表假设读取前没有其他可见的显式赋值。编译器不合并分支的读取权限。省略花括号的分支也遵守同一规则。需要在分支后读取时，可以在外层赋值，用条件表达式选择写入值。

```tsx
useEffect(() => {
  x.next = tick > 0 ? x + 1 : x - 1;
  y.next = x.next * 2; // 读取上一行写入的暂存值
  x.next = x.next + 1; // 再次写入，x 仍为本轮当前值
}, [tick]);
```

首次赋值的右侧不能读取尚未声明的 `x.next`。禁止使用 `x.next++`。`x.next += 1` 需要先读取旧值，不能用来声明。`x.next` 本身不属于响应式值，不能作为 Effect 依赖或 Props 绑定值。

编译器改写响应式读写时须遵守 JS/TS 词法作用域。局部变量、函数参数、解构绑定、提升的 `var` 以及 `switch` 和 `catch` 块中的同名绑定都要按实际作用域解析。

### 2.3 调度顺序与收敛提交边界

**任何时刻写入 `.next`，都在下一次逻辑 Pass 开始时提交。** 点击事件、rAF、定时器、Effect 和 Props 回调遵循同一规则。生成的 `set_state` 同步更新暂存值并调用 `scheduleFlush()`。调度器通过微任务合并请求，同一状态在提交前以最后一次写入为准。

每个逻辑 Pass 在独立的微任务中执行，避免长时间阻塞调用栈；只有当所有级联写入全部收敛（本轮结束后无新挂起任务）时，才在当前微任务末尾统一执行一次宿主提交、清理与存储回收：

```text
set_state 或列表命令入队
    ↓
scheduleFlush() -> queueMicrotask
    ↓
Microtask Pass K:
    ├── swapAtomics()         // 1. 提交原子状态
    ├── applyListCommands()   // 2. 提交列表变更
    ├── executeSystems()      // 3. 执行 Hook、累计脏 Host 位、即时处理分支退出
    └── pending ?
          ├── 是 -> queueMicrotask(Pass K+1)   // 未收敛：跳过本轮 Commit，让出调用栈
          └── 否 -> 收敛收尾（当前微任务末尾执行一次）:
                      ├── beginCommit()
                      ├── commitHosts()        // 4. 仅将终值与上次提交值不同的 prop 写入宿主
                      ├── endCommit()
                      ├── runCleanups()        // 5. 执行卸载清理
                      └── releaseStorage()     // 6. 回收待卸载实体槽位
```

1. **提交原子状态**。`swapAtomics()` 统一推进原子状态已分配的 `prev` 列，并将暂存值写入当前列。本轮不再提交原子状态。
2. **提交列表变更**。`applyListCommands()` 按第 2.4.1 节应用列表命令，确定本轮列表成员。此时不执行组件生命周期代码，也不回收待卸载实体的物理行。
3. **执行 Hook**。两项提交全部完成后，`executeSystems()` 按第 5.1.2 节遍历 System 和 Entity。新挂载的实例执行 `init(id)`，已挂载且保留的实例执行 `update(id)`。确定本轮卸载的子树跳过全部 Hook。若本轮产生新的 `.next` 写入或列表命令（`pending = true`），调度器跳过宿主提交，并安排下一个微任务执行下一轮逻辑 Pass（带有最大收敛深度保护，防止无限自反馈死循环）。
4. **收敛后统一更新宿主与回收**。当某轮 `executeSystems()` 结束后 `pending === false`（状态收敛至终值），在当前微任务末尾统一执行一次 `beginCommit() -> commitHosts() -> endCommit() -> runCleanups() -> releaseStorage()`。`commitHosts()` 对脏 Host 按终值与上次已提交值做 `Object.is` 去重，避免跨 Pass 往返归位（如 `1 → 2 → 1`）或等值复合表达式触发多余的 `setHostProp`。卸载时先移除 Host，再执行 Cleanup，最后按第 3.3 节回收物理行。

同步调试/测试入口提供 `flush()`（驱动全部 Pass 直到收敛并完成最终 Commit）与 `flushPass()`（仅执行单个逻辑 Pass，未收敛时不触发 Commit）。

变化判断使用 `Object.is` 比较定宽转换后的值。若当前值为 0，暂存值在提交前从 0 变为 1 又回到 0，该状态不会因此触发 Hook。

#### 2.3.1 示例：多 Pass 逻辑暂存与收敛后统一提交

```tsx
useEffect(() => {
  console.log(y);      // 9
  y.next = y + 1;
  console.log(y.next); // 10
  console.log(y);      // 9
}, [x]);

return <host y={y} />;
```

假设已完成初始化，Pass N 开始时提交了 `x` 的变化，触发上述 Effect。此时 `y` 为 9，期间没有其他写入。

| 时点 | `col_y_prev` | `col_y` | `col_y_next` | Host 的 y |
| --- | ---: | ---: | ---: | ---: |
| Pass N `swapAtomics()` 后 | 9 | 9 | 9 | 9 |
| Pass N Hook 执行完毕（`pending = true`，跳过 Commit） | 9 | 9 | 10 | 9 |
| Pass N+1 `swapAtomics()` 后 | 9 | 10 | 10 | 9 |
| Pass N+1 收敛并执行 `commit(hosts)` 后 | 9 | 10 | 10 | 10 |

Pass N+1 中，订阅 `y` 的 Hook 能看到 `9 → 10`；示例中的 Effect 只订阅 `x`，不会因为 `y` 的变化再次执行。整个收敛周期仅执行一次 `beginCommit / commitHosts / endCommit`，直接将终值 `10` 提交给宿主。

### 2.4 动态列表 `useList<T>()`

**`useList<T>()` 管理列表项的增删和初始数据，`<For>` 声明每个列表项对应的组件，组件用自己的 Hook 管理运行时状态。** 泛型 `T` 描述初始数据。列表声明无需引用组件，模板通过 `<For>` 显式传递初值和上游响应式 Props。

```tsx
type ParticleInit = { id: EntityId; x: f32; y: f32 };

function App(props: { tick: Reactive<i32>; gravity: Reactive<f32> }) {
  const particles = useList<ParticleInit>([{ x: 0, y: 0 }]);

  function spawn() {
    particles.add({ x: 0, y: 0 });
  }

  return (
    <>
      <host onClick={spawn} />
      <For each={particles}>
        {(item) => (
          <Particle
            id={item.id}
            x={item.x}
            y={item.y}
            tick={props.tick}
            gravity={props.gravity}
            onDestroy={particles.remove}
          />
        )}
      </For>
    </>
  );
}

function Particle(props: {
  id: EntityId;
  x: f32;
  y: f32;
  tick: Reactive<i32>;
  gravity: Reactive<f32>;
  onDestroy: (id: EntityId) => void;
}) {
  const x = useSource<f32>(props.x);
  const y = useSource<f32>(props.y);
  const vy = useSource<f32>(0);

  useEffect(() => {
    vy.next = vy + props.gravity;
    y.next = y + vy.next;
    if (y.next > 1000) props.onDestroy(props.id);
  }, [props.tick]);

  return <host x={x} y={y} />;
}
```

`T` 必须是包含 `id: EntityId` 的定长结构体，其他字段均为纯定宽标量类型（非 `Reactive<T>`，创建后即冻结）。单个数值也要声明为 `{ id: EntityId; value: i32 }`。编译器拒绝 `useList<i32>()` 和缺少 `id` 的结构体。

`useList<T>(initialItems)` 在组件挂载时读取一次初始数组。省略参数时创建空列表。初始项和 `add(value)` 使用相同的输入格式，调用方只传业务字段，框架为每项生成独立的 `EntityId`。初始项直接构成本轮列表，`<For>` 在挂载当轮即可读取，无需排队或额外调度。

上例的对象字面量提供各字段的初值，列表不持有可供外部修改的普通 JS 对象。当前列表、迭代变量和字段均只读。`item.y` 始终表示初始位置，组件写入 `y.next` 不会改动它。禁止 `item.y = ...`、`item.y.next = ...` 和直接改写列表元素。

同一个列表的所有 Particle 共享同一个 `particles.remove` 函数引用。它绑定所属列表，可以直接作为 Prop 传递，不依赖调用时的 `this`。Particle 通过只读的 `props.id` 指定要删除的项，无需为每个实例创建捕获 ID 的闭包。

#### 2.4.1 列表命令与身份

**普通初始化语句和 Cleanup 中禁止调用 `add`、`remove` 和 `clear`，违反时编译报错。** 初始化时可以登记回调。上例中的 `spawn` 在点击时才调用 `add`。挂载时执行的 Effect 仍遵守下表的下一轮提交规则。

| 调用 | 同步行为 | 下一轮提交时的效果 |
| --- | --- | --- |
| `list.add(value)` | 记录定宽初值，返回稳定的列表项 ID | 在逻辑末尾新增一项 |
| `list.remove(id)` | 记录删除请求 | 移除该 ID 对应的项 |
| `list.clear()` | 记录清空请求 | 清空执行到该命令时的列表 |

列表方法将命令按调用顺序写入命令缓冲区并请求 `scheduleFlush()`。无需复制整张列表或通过 `.next` 操作列表。`applyListCommands()` 只应用本轮开始前收到的命令，`flush()` 期间新增的请求留到下一轮。按提交后的成员决定挂载与卸载，遵循第 4.4、4.5 节。同批新增后又删除的项从未挂载，无需执行 Cleanup。

`EntityId` 标识列表项，受所属列表和代际保护。即使两次 `add` 的初值相同，返回的 ID 也标识不同的列表项。每个 `<For>` 按列表项身份关联自己的 Entity，列表位置和物理行号都不能用作身份。第 3.3 节的尾行补位不改变列表项 ID。旧删除请求不能误删复用存储的新项。

## 3. Archetype 存储与代际安全

当前采用列式存储（SoA）。原子状态与派生值按类型存入 `Int32Array`、`Float32Array`、`Uint8Array`、`BigInt64Array` 等定宽列。同一实体的数据列使用相同的物理行号 `row`。表内的 `id` 在实体存活期间保持不变，物理行号可以变化。

### 3.1 原子状态与 Memo 的列布局

同一个响应式值 `x` 的各列使用相同的定宽类型。当前列保存读取 `x` 时的值，暂存列用于读写 `x.next`，上一轮值列用于比较变化。表中「—」表示不分配。

| 响应式值 | 有订阅者 | 当前值 `col_x` | 暂存值 `col_x_next` | 上一轮值 `col_x_prev` |
| --- | --- | --- | --- | --- |
| `useSource` | 否 | 分配 | 分配 | — |
| `useSource` | 是 | 分配 | 分配 | 分配 |
| `useMemo` | 否 | 分配 | — | — |
| `useMemo` | 是 | 分配 | — | 分配 |

Memo 自动收集的依赖、Effect 显式声明的依赖以及需要判断变化的模板绑定都计入订阅。仅在初始化时读取 `x`，或在 Effect 内读取但未将其列为依赖，都不会单独要求分配 `col_x_prev`。同一状态的所有订阅者共享这一列，跨表订阅也读取源实体的当前值和上一轮值。

### 3.2 原子状态与 Memo 列的更新时间

#### 3.2.1 原子状态在轮首统一提交

实体初始化或复用槽位时，将定宽转换后的初值写入该状态的所有已分配列。每轮开始时，在 `applyListCommands()` 之前调用一次 `swapAtomics()`，每张表只遍历一次，多个 System 共享同一张表时也只推进一次。所有表的原子状态提交完毕后才应用列表命令。

```js
// x 被依赖，y 没有订阅者。以下代码对每个存活实体执行。
col_x_prev[row] = col_x[row];
col_x[row] = col_x_next[row];
col_y[row] = col_y_next[row];
```

提交后 `col_x_next[row]` 保留刚提交的值，读取权限仍按第 2.2 节判断。**即使本轮没有写入，也要推进已分配的上一轮值列**，否则同一次变化会在后续调度中重复触发 Hook。

#### 3.2.2 Memo 在执行到声明位置时更新

Memo 只有当前值列和按需分配的上一轮值列，无需暂存列。初始化时将计算结果写入这两列（若已分配）。后续更新执行到该 Memo 时，先保留上次结果，再判断是否重算。即使跳过重算，也要让后续订阅者看到结果未变。`swapAtomics()` 只提交原子状态，不改动 Memo 列。

### 3.3 动态列表的连续存储与代际安全

每个 `<For>` 使用 **Swap Remove + FreeList**。存活数据连续排列，FreeList 只回收实体 ID。稳定身份由所属表、`id` 和实体代际共同确定。

| 数据 | 索引 | 尾行补位时的处理 |
| --- | --- | --- |
| 状态、Memo、Props、内联分支的局部状态与代际、随行保存的 Host 和 Cleanup 引用 | `row` | 随实体一起搬移 |
| `rowToId[row]` 和 `idToRow[id]` | 物理行与实体 ID | 更新补位实体的双向映射，解除被删除实体的映射 |
| `alive[id]` 和 `gen[id]` | 实体 ID | 仅被删除的实体失效并递增代际，补位实体保持不变 |

- 创建时优先复用空闲 ID，在表尾追加一行并初始化。删除时按第 4.5.1 节完成 Host 移除和 Cleanup，再调用 `free(id)`。若删除的是非尾行，将尾行移到空位，缩短表并回收已失效的 ID。搬移不触发重新挂载、清理或 Host 重排。
- 扫描某张表的 Hooks 时保持该表的行位置稳定。待卸载实例按第 4.5.1 节跳过，不能因补位漏跑或重复执行。批量释放时通过稳定身份定位最新行号。只要后代 Cleanup 仍需读取父级数据，就保留相应存储。
- `reset()` 使仍存活的 ID 失效并递增其代际。禁止用 `gen.fill(0)` 重置。扩容时保留已有代际。
- 外部闭包捕获 `id` 和创建时的 `myGen`。写入前检查 `alive[id]` 和 `gen[id] === myGen`，失效时静默丢弃写入，通过后用 `idToRow[id]` 定位当前行。跨表的 `__parent` 及 Host 绑定也必须在补位后指向原实体，不能长期持有未经修正的物理行号。

每个内联的条件分支在父表中拥有独立的代际列（如 `gen_panel[row]`）。嵌套的条件分支也各自分配一列。

- 分支卸载时，所有仍挂载的后代分支一同卸载，即使它们自身的条件仍为真。每个退出的分支在 Cleanup 完成后、重置局部状态前各递增一次自己的代际。仍存活的父实体和兄弟分支保留各自的代际。
- 分支内创建的外部闭包同时捕获父实体和所属分支的代际。写入分支状态前校验实体身份，定位当前行，再校验所属分支代际。任一不匹配就静默丢弃写入。重新挂载时沿用递增后的代际，禁止随局部状态一起清零。

假设内联分支 A 包含内联分支 B，两者都已挂载，父实体保持存活。下表展示本轮条件对代际的影响。

| A 的条件 | B 的条件 | `gen_A[row]` | `gen_B[row]` | B 的原回调写入 B |
| --- | --- | --- | --- | --- |
| 真 | 真 | 不变 | 不变 | 允许 |
| 真 | 假 | 不变 | 递增 | 丢弃 |
| 假 | 无需判断 | 递增 | 递增 | 丢弃 |

因此 B 的回调只需检查实体的 `gen[id]` 和所属分支的 `gen_B[row]`，无需逐层检查中间分支。

## 4. 组件生命周期与 Hook 执行

首次挂载或重新挂载时执行 `init(id)`，后续调度中保留的实例执行 `update(id)`。卸载时跳过本轮更新，移除 Host 后执行 `cleanup(id)`。

| 行为 | `init` | `update` | `cleanup` |
| --- | --- | --- | --- |
| 普通初始化语句 | 执行 | — | — |
| `useList` | 建立初始列表 | — | — |
| `useSource` | 初始化 | — | — |
| `useMemo` | 无条件计算 | 按依赖计算 | — |
| `useEffect` | 无条件执行 | 按依赖执行 | — |
| Cleanup | 登记 | — | 执行 |

### 4.1 挂载时执行 init

`init(id)` 按源码声明顺序同步执行一次。普通语句与 Hook 交错执行。`useSource` 设置初值，`useMemo` 在声明处计算一次，`useEffect` 在声明处立即执行一次。挂载时无需比较依赖，也不把 Effect 集中到初始化末尾。

SoAR 禁止 Hook 读取同一组件中声明在该 Hook 之后的变量，包括普通 JS 变量和响应式变量。编译期检查的实现见第 6 节。

```tsx
export function Counter(props: { start: number }) {
  const x = useSource<i32>(props.start);
  const doubled = useMemo<i32>(() => x * 2);
  const plusOne = useSource<i32>(doubled + 1);

  useEffect(() => console.log(doubled), [doubled]);
  console.log(plusOne); // start 为 3 时，挂载依次输出 6、7
  return <host value={doubled} />;
}
```

### 4.2 Memo 自动收集依赖，Effect 显式指定依赖

#### 4.2.1 `useMemo<T>(fn)`

`useMemo` 只接收计算函数，禁止传入第二个参数。编译器必须在编译期进行语义级依赖追踪。从计算函数出发，按符号绑定解析引用，沿调用链递归分析被调用的函数，收集直接或间接读取的响应式值。按实际绑定去重，普通 JS 值和冻结 prop 不参与触发。

本地数据源（`Source<T>`）、响应式 prop（`Reactive<T>`）和其他 Memo 的结果都是依赖追踪的终点。读取另一个 Memo 时，订阅它的结果即可。即使上游数据源变化，只要该 Memo 的结果未变，就不会因这项依赖触发下游重算。

```tsx
const a = useSource<i32>(1);
const b = useSource<i32>(2);

function calculate() {
  return a + b;
}

const total = useMemo<i32>(() => calculate()); // 沿调用链收集 a、b
const doubled = useMemo<i32>(() => total * 2); // 只收集 total
```

Memo 是基于本轮已提交状态的纯计算。计算函数及其调用的函数均不得读写 `.next`，使派生结果与本轮暂存写入的先后顺序无关。

#### 4.2.2 `useEffect(fn, [deps])`

`useEffect` 必须显式传入非空依赖数组。只有列入数组的响应式值参与更新触发判断。函数体可以读取其他状态的当前值和按第 2.2 节取得读取权限的本地暂存值，这些读取不会自动增加依赖。

```tsx
useEffect(() => {
  vy.next = vy + gravity;
  y.next = y + vy.next; // 立即使用上一行暂存的新速度
}, [tick]);
```

初始化之后，只有 `tick` 的提交值发生变化才推进模拟。单独改变 `gravity` 不会推进模拟，下一次 `tick` 变化时会读到届时已提交的重力值。若第二行改为 `y.next = y + vy`，使用的就是本轮已提交的速度。

TypeScript 将依赖数组约束为 `readonly [AnyReactive, ...AnyReactive[]]`。编译器同样拒绝省略依赖数组、空数组、普通冻结值和 `state.next`。订阅状态时写 `[state]`，一次性挂载逻辑直接写在组件顶层。

### 4.3 后续更新时执行 update

`update(id)` 只按声明顺序检查 Memo 和 Effect，跳过普通初始化语句和 `useSource` 初值计算。每个 Hook 在一次 Schedule 中最多执行一次，不回溯、不重排。

- **原子状态在全部 Hook 执行前统一提交。** 所有订阅同一状态的 Hook 对该状态是否变化有一致的判断。Effect 写入 `.next` 不会在本轮触发其他 Hook。
- **派生值在本轮依次计算。** Memo 的任一依赖变化时，按声明顺序重算。若定宽转换后的结果与原值不同，后续依赖它的 Memo、Effect 和 Host 绑定在本轮就能消费新结果。

```tsx
const a = useSource<i32>(0);
const tick = useSource<i32>(0);
const before = useMemo<i32>(() => a * 2);

useEffect(() => {
  if (tick > 0) a.next = 10;
}, [tick]);

const after = useMemo<i32>(() => a * 3);
```

假设已完成初始化，第 N 轮开始时 `tick` 从 0 提交为 1。第 N 轮执行 Effect 时将 `a.next` 写为 10，期间没有其他写入。

| 时点 | a | a.next | before | after |
| --- | ---: | ---: | ---: | ---: |
| 初始化结束 | 0 | 0 | 0 | 0 |
| 第 N 轮更新 Host 后 | 0 | 10 | 0 | 0 |
| 第 N+1 轮结束，两个 Memo 均已重算 | 10 | 10 | 20 | 30 |

两个 Memo 分处 Effect 前后，在同一轮 Hook 阶段看到的 `a` 始终相同。若 Host 同时绑定 `a` 和 `after`，第 N 轮显示 0 和 0，第 N+1 轮显示 10 和 30。

#### 4.3.1 直接比较依赖值

**第一版以正确性为先。** 每轮遍历全部 System，对进入 `update(id)` 的实例按声明顺序检查 Hook。Hook 执行不使用脏标记、脏位图或逐 Hook 的依赖快照。每个 Hook 直接比较各依赖的当前值和上一轮值，任意一项不同就执行一次。挂载规则见第 4.1 节。

```js
// 仅展示触发条件，省略第 3.2.2 节的 Memo 上一轮值维护。
if (!Object.is(col_a_prev[row], col_a[row])) {
  col_before[row] = (col_a[row] * 2) | 0;
}

if (!Object.is(col_tick_prev[row], col_tick[row])) {
  if (col_tick[row] > 0) set_a_next(row, 10);
}

if (!Object.is(col_a_prev[row], col_a[row])) {
  col_after[row] = (col_a[row] * 3) | 0;
}
```

假设第 N+1 轮之后，其他状态又触发了一次调度，且 `a.next` 未再变化。

| Hook 检查时的轮次 | `col_a_prev` | `col_a` | 两个 Memo 的行为 |
| --- | ---: | ---: | --- |
| N | 0 | 0 | 均跳过，Effect 只改写暂存值 |
| N+1 | 0 | 10 | 均重算一次 |
| N+2 | 10 | 10 | 均跳过 |

### 4.4 挂载与更新的调度边界

**同一实例在同一轮内不能同时执行 `init(id)` 和 `update(id)`。** 首次执行由 `init(id)` 完成，无需额外的首刷标记或专门安排一次更新。

按同一组件实例在 `flush()` 开始前的挂载状态和本轮模板的判断结果选择执行入口。

| 轮前已挂载 | 本轮应存在 | `init` | `update` | `cleanup` |
| --- | --- | --- | --- | --- |
| 否 | 否 | — | — | — |
| 否 | 是 | 执行 | — | — |
| 是 | 是 | — | 按依赖执行 Hook | — |
| 是 | 否 | — | — | 移除 Host 后执行 |

- 在 `executeSystems()` 中挂载时，`init(id)` 直接使用本轮已提交的值。即使父级传入的 prop 在轮首发生变化，子组件的 Memo 和 Effect 也只在初始化时各执行一次。后续 System 访问共享表时不得再次更新该实例。
- 挂载与更新按组件实例区分。父组件执行更新时，新进入的内联分支执行初始化。分支每次重新挂载都执行新的 `init(id)`。
- `init(id)` 中的 Effect 回调遵循第 2.2 节的读写规则，写入在下一次 `swapAtomics()` 时提交。

例如，父组件已完成初始化，第 N 轮条件分支首次挂载 Child。

```tsx
function Child() {
  const x = useSource<i32>(0);

  useEffect(() => {
    if (x === 0) x.next = 1;
  }, [x]);

  return <host value={x} />;
}
```

| 轮次 | Effect 执行情况 | `commit(hosts)` 行为 |
| --- | --- | --- |
| N | `init(id)` 中的 Effect 读取 `x === 0`，将 `x.next` 写为 1（`pending = true`） | 未收敛，跳过本轮 Commit |
| N+1 | `x` 提交为 1，Effect 再次执行，条件不成立，跳过写入（`pending = false`） | 收敛，一次性创建/提交 Host，value 为 1 |

（若 `Child` 作为根组件同步挂载，同步挂载阶段会直接创建 Host 且 value 为 `0`，随后微任务收敛将其更新为 `1`。）

### 4.5 卸载清理（Cleanup）

`.tsx` 组件在顶层通过 `useCleanup(() => ...)` 声明卸载清理函数，最后通过 `return <...>...</...>` 返回模板。

```tsx
export function Timer() {
  const seconds = useSource<i32>(0);
  const timer = setInterval(() => { seconds.next = seconds + 1; }, 1000);

  // 卸载时停止计时
  useCleanup(() => clearInterval(timer));

  return (
    <>
      <host value={seconds} />
    </>
  );
}
```

- **编译**：编译器提取组件顶层的 `useCleanup(fn)` 调用，不允许在条件或循环内嵌套调用，也不允许组件体在最终 JSX 之前提前 `return`。
- **挂载与更新**：每个实例在初始化时登记自己的清理函数。清理函数可以访问初始化时创建的资源句柄，不参与 Hook 管线，也不会随依赖变化重复执行。
- **卸载**：每个已登记的清理函数在对应实例卸载时执行一次。同批卸载的组件按第 5.1 节的父子与兄弟顺序清理。静态子组件与父组件共享存储，所有相关清理函数执行完毕后才能释放共享槽位。分支退出或列表项移除时，先执行对应实例的清理函数，再重置内联分支的局部状态或调用 `free(id)` 释放独立槽位。

**Cleanup 对响应式状态和列表只读。** 禁止写入任何组件的响应式状态或提交列表命令。该限制沿同步调用链生效，包括辅助函数和 Props 回调。编译器对可静态确定的违规调用报错。

| Cleanup 中的操作 | 是否允许 |
| --- | --- |
| 读取 Source、Memo 和 `Reactive<T>` Prop 的当前值 | 是 |
| 取消定时器、移除事件监听、释放资源 | 是 |
| 读取或写入 `x.next` | 否 |
| 调用列表的 `add`、`remove`、`clear` | 否 |
| 调用会写入父级状态或删除列表项的 Props 回调 | 否 |

#### 4.5.1 卸载当轮的执行与读值

1. **先判断实例是否保留。** 父级依据本轮当前值决定分支和列表项的去留。确定卸载的实例及其后代跳过本轮及后续未收敛 Pass 的全部 Memo 和 Effect，即使依赖刚发生变化。内联条件分支退出时立即递增分支代际（使旧回调当场失效），并将待移除 Host 与 Cleanup 登记入队，确保同一收敛周期内即便发生分支再次进入（如 `true → false → true`）也不丢失清理与代际隔离。仅写入 `.next` 不会提前触发卸载。
2. **收敛后先移除 Host 再执行 Cleanup。** 在收敛末尾的 `commit(hosts)` 中先移除全部待卸载宿主节点，随后执行组件级与分支级 Cleanup。清理完成前保留其读取所需的存储，最后在 `releaseStorage()` 释放实体槽位。
3. **Cleanup 始终读取响应式值的当前列。** 只读响应式 prop 直接读取来源的当前列。单 Pass 卸载时，原子状态的当前列保存轮首提交的值，Memo 的当前列保存最近一次计算的结果；若同一收敛周期包含后续 Pass，Cleanup 读取的是收敛后的当前列终值，不额外保留中间 Pass 快照，也不触发额外计算。

例如，已挂载的 Panel 由父组件的 `visible` 控制，父组件将原子状态 `count` 传给 Panel。

```tsx
function Panel(props: { count: Reactive<i32> }) {
  const doubled = useMemo<i32>(() => props.count * 2);
  useEffect(() => console.log("effect", props.count), [props.count]);

  useCleanup(() => console.log("cleanup", props.count, doubled));

  return <host value={doubled} />;
}
```

初始化后 `visible` 为 true、`count` 为 0。一次点击同时执行 `visible.next = false` 和 `count.next = count + 1`。下一轮开始时 `count` 提交为 1，Panel 退出分支。它的 Memo 保留上次结果 0，Effect 跳过，Host 直接移除。唯一的 Panel 日志是 `cleanup 1 0`。

如果父组件改为传入 Memo 结果，假设同一次点击仍将 `count` 从 0 更新为 1，并隐藏 Panel。

```tsx
// 父组件中，count 和 visible 已在前面声明
const doubled = useMemo<i32>(() => count * 2);

return (
  <If when={visible}>
    <Panel value={doubled} />
  </If>
);
```

```tsx
function Panel(props: { value: Reactive<i32> }) {
  const result = useMemo<i32>(() => props.value * 3);
  useCleanup(() => console.log(props.value, result));

  return <host value={result} />;
}
```

| 时点 | 父级 `count` | 父级 `doubled`（即 `props.value`） | Panel 的 `result` |
| --- | ---: | ---: | ---: |
| 点击前 | 0 | 0 | 0 |
| 轮首提交原子状态后 | 1 | 0 | 0 |
| 父级重算 Memo，确定 Panel 卸载 | 1 | 2 | 0 |
| 移除 Host 后执行 Panel 的 Cleanup | 1 | 2 | 0 |

父级已重算 `doubled`，Panel 跳过了本轮的 `result` 计算。因此 Cleanup 输出 `2 0`。

需要释放多个资源时，可在同一个 `useCleanup(() => { ... })` 中依次取消动画帧、清除定时器或移除事件监听，或按声明顺序多次调用 `useCleanup`。

## 5. 全程序编译与组件组合

### 5.1 System 划分与执行顺序

编译器展开整个 App 的组件调用，按展开后的语法位置划分 System。同一个组件在不同位置可以生成不同的 System。共享同一张表的多个 System 各自负责对应声明位置的初始化、更新和清理代码，每个 Hook 只归属一个 System。

**`<For>` 生成的 System 是循环体的逻辑父级。** 外层组件只在模板中确定整个循环的位置。循环体的直接子组件归属该 System，每次迭代产生的 Entity 对应一个父实例。即使部分 Hook 被拆到其他 System，逻辑归属也保持不变。

**以下约束分别适用于初始化、Hook 更新和同批卸载的 Cleanup。** 只比较参与该阶段的实例。

| 比较范围 | 是否保证顺序 | 执行规则 |
| --- | --- | --- |
| 父子组件 | 是 | 父先于子 |
| 同一实例内的 Hook、静态子组件和内联分支 | 是 | 按声明位置执行，只计入参与该阶段的部分 |
| 同一模板中不同的 `<For>` | 是 | 按编译期固定的 System 顺序执行 |
| 同一个 `<For>` 的不同迭代实例 | 否 | `init`、`update`、`cleanup` 均不承诺列表顺序或创建顺序 |
| 不同父实例下的同层组件 | 不要求逐棵子树交替 | 遵循固定的 System 顺序 |

例如，两个列表项通过回调写入同一个父状态时，不能依赖某个列表项总是最后写入。Renderer 的有序提交也不提供这种执行顺序保证。

下表按语法结构自身判断是否需要独立的执行和存储资源。

| 语法结构 | 独立 System | 独立 Archetype | 独立 `gen` 列 |
| --- | --- | --- | --- |
| 静态子组件 | 否 | 否 | 否 |
| `<If>` | 否 | 否 | 是，每个分支一列 |
| `<For>` | 是 | 是 | 是，按实体 ID 索引 |

静态子组件和条件分支共享父实体的表与 `id`，用作用域前缀区分局部列，原子 prop 直接引用父列。静态子组件沿用所在作用域的代际。条件分支强制内联，独立管理挂载和卸载，见第 3.3 节和第 5.1.4 节。每个 `<For>` 都切分父级代码，每个循环项是独立 Entity，通过 `__parent` 关联父实体。

不支持递归组件。编译器在展开时检查嵌套深度，超过上限时报错并提示不支持递归组件。

#### 5.1.1 编译期固定的 System 数组

编译器按展开后的静态语法层级广度优先排列 System，同层按模板声明顺序排列。共享父表的代码段按所执行组件的语法位置排序。每个 System 在固定的 `systems` 数组里只出现一次，每轮由 `executeSystems()` 调用一次。System 之间禁止嵌套调用。运行时挂载、卸载和列表增删保留 System 的索引，即使表暂时为空也不移除对应的数组项。

```tsx
return (
  <>
    <For each={items}>
      {(item) => <Card x={item.x} />}
    </For>
    <Panel />
    <For each={items2}>
      {(item) => <Card x={item.x} />}
    </For>
  </>
);
```

**每个 `<For>` 都是 System 的切分边界。** 循环之后的静态组件从新的父级 System 继续执行，`init`、`update` 和 `cleanup` 一起切分。即使组件只有初始化语句或 Cleanup，也要保留其声明位置。相邻静态组件的生命周期代码可以按声明顺序合并到同一段。此规则也适用于最后一个循环之后的静态组件。

假设 App、Card 和 Panel 都有 Hook，编译结果如下。

```js
const systems = [
  SystemApp,    // App 的生命周期代码，共享 AppArchetype
  SystemCard1,  // 第一个列表
  SystemApp_1,  // Panel 的生命周期代码，共享 AppArchetype
  SystemCard2,  // 第二个列表
];
```

`Panel` 的 JSX 保留在父组件中，与 App 共享父实体的表和 `id`。`Panel` 的三个生命周期阶段都由 `SystemApp_1` 负责。两个列表各自拥有独立的表。即使第一个列表为空，`SystemApp_1` 仍在索引 2 执行，第二个列表仍由索引 3 的 System 处理。

假设两个列表各有一个 Card，分别记作 Card1 和 Card2。三个组件共同参与某个阶段时，顺序如下。

| 阶段 | 执行时机 | 组件顺序 |
| --- | --- | --- |
| `init` | 挂载时，包含首次 Hook 执行 | Card1 → Panel → Card2 |
| `update` | 后续更新时，按依赖检查 Hook | Card1 → Panel → Card2 |
| `cleanup` | 同批卸载时，移除对应 Host 后 | Card1 → Panel → Card2 |

`commit(hosts)` 按 System 顺序执行已登记的 Cleanup，无需再次调用 `executeSystems()`。共享存储的释放时机遵循第 4.5 节。

#### 5.1.2 Schedule 的两层遍历

每次 `flush()` 进入 `executeSystems()` 阶段，**外层按固定索引顺序遍历 System，内层由每个 System 按连续物理行遍历自己的 Entity**。每个 System 只展开自己负责的 Hook。共享表的 System 可以多次访问同一实体，每个 Hook 每轮仍最多执行一次。

```js
function executeSystems() {
  for (let i = 0; i < systems.length; i++) {
    systems[i]();
  }
}

// 以第一个列表为例，直接用 row 访问本表各列
function SystemCard1() {
  const { cols, count } = Card1Arch;
  for (let row = 0; row < count; row++) {
    // 跳过待卸载实例。新挂载时执行初始化，保留的实例按声明顺序检查 Hook。
  }
}
```

编译器将 Hook 展开到循环内，保持可由 TurboFan 优化的稳定热循环。遍历本表无需 `order[i]`、逐行查询 ID 映射或动态分派执行函数。外部回调与跨表访问仍需正确定位目标实体。第一版不按变化范围跳过 System 或存活 Entity。

#### 5.1.3 嵌套列表的顺序验证

假设 App 中的一个 `<For>` 创建了 Group1 和 Group2。每个 Group 的模板中先循环创建两个 A，再循环创建两个 B。下标第一位表示所属 Group，第二位表示迭代位置。

| 固定的 System 顺序 | 一种合法的 Entity 执行顺序 |
| --- | --- |
| SystemApp | App |
| SystemGroup | Group1 → Group2 |
| SystemA | A22 → A12 → A21 → A11 |
| SystemB | B11 → B12 → B21 → B22 |

两个 Group 都先于自己的子组件执行。每个 Group 的 A 循环先于 B 循环，A12 可以先于 A11，B12 也可以先于 B11。嵌套列表的每一层分别适用第 5.1 节的规则。

#### 5.1.4 条件分支强制内联

**所有 `<If>` 分支都按模板声明位置内联到所在的 System。** 嵌套条件逐层应用同一规则。分支代码的大小和复杂度不参与 System 划分。切换条件时只改变参与执行的实例，固定的 System 数组保持不变。

**内联以 `<For>` 为边界。** 分支内部遇到 `<For>` 时，循环体仍生成独立 System 和子表。循环后的静态组件按第 5.1.1 节切分全部生命周期代码。分支退出时，循环项也随之卸载。

例如，A 和 B 在各自的 Effect 中调用 `props.onRun()`。父组件通过回调记录执行顺序。

```tsx
<For each={items}>
  {(item) => (
    <>
      <A onRun={() => log("A", item.id)} />
      <If when={show}>
        <B onRun={() => log("B", item.id)} />
      </If>
    </>
  )}
</For>
```

假设列表有两个循环项，下表用 1 和 2 代指两个不同的 `EntityId`。每次迭代先执行 A，再就地判断是否执行 B。

| `show` | 物理顺序为 1、2 | 物理顺序为 2、1 |
| --- | --- | --- |
| `false` | A1 → A2 | A2 → A1 |
| `true` | A1 → B1 → A2 → B2 | A2 → B2 → A1 → B1 |

改变分支代码规模不能把同一迭代内的 A 和 B 拆开，`A1 → A2 → B1 → B2` 仍不合法。

#### 5.1.5 Host 顺序由 Renderer 决定

`commit(hosts)` 按 Renderer 的宿主语义提交。ECS 无需为有序 Host 重排实体或改变 Hooks 遍历方式。需要保序的 Renderer 必须能从模板和当前列表确定节点位置。

| Renderer 场景 | 兄弟顺序 | 删除 B 后的示例 |
| --- | --- | --- |
| DOM 等有序宿主 | 必须与模板和当前列表一致，保留父子关系、嵌套结构及静态兄弟的位置 | A、C、D、E |
| 绘制结果与顺序无关的粒子 | 可按物理行提交，无需维护逻辑排列 | A、E、C、D |

初始列表为 A、B、C、D、E。删除 B 后，E 在表中补位。DOM 只需移除 B 对应的节点，E 的节点保留原位。插入或重排时，Renderer 按目标位置处理每个列表项的全部宿主节点。有序宿主可按模板树深度优先创建和移除节点，也可通过插入锚点保证相同的树结构。需要透明混合排序的粒子由 Renderer 按绘制要求排序。所有 Renderer 仍遵守先移除 Host、后执行 Cleanup 的约束。

### 5.2 Props 与单向数据流

| Prop | 传入方式 | 子组件中的行为 |
| --- | --- | --- |
| 响应式引用，如 `x: Reactive<i32>`、`flag: Reactive<bool>` | 传入上游 `Source<T>`、Memo 结果或透传的 `Reactive<T>` prop | 类似指向祖先表列的只读指针，可被 Memo 收集或列为 Effect 依赖 |
| 普通 / 冻结类型（非 `Reactive<T>`），包括裸 `i32` / `f32`、`number`、`string`、对象 | 初始化时传入（包含列表项初值 `item.x` 或响应式值的挂载快照） | 初始化时冻结为当次快照，后续不随父级变化，不参与依赖判断 |
| 列表项身份，如 `id: EntityId` | 显式传入 `id={item.id}` | 只读，随列表项保持稳定 |
| 列表删除回调，如 `onDestroy={particles.remove}` | 同一列表共享函数引用 | 调用 `props.onDestroy(props.id)` 请求下轮删除 |
| 回调，如 `onHit={() => { a.next = a - 10; }}` | 父组件提供函数 | 调用时由父组件校验代际并写入暂存值，下一轮统一提交 |

子组件不能将 prop 声明为 `Source<T>`。类型系统不向 `Reactive<T>` 暴露 `.next`，编译器同时禁止对该 prop 直接赋值或写入其 `.next`。

`Reactive<T>` prop 必须匹配精确位宽，且不接受 `<Card x={a + 1} />` 这样的表达式或静态列表项字段 `item.x`。需要派生值时，先声明 `const value = useMemo<i32>(() => a + 1)`，再传入 `<Card x={value} />`。编译器不会隐式生成 Memo 列。

### 5.3 静态 Props 的存储

编译器按普通冻结 prop 的使用方式选择存储策略。

| 使用方式 | 存储策略 |
| --- | --- |
| 只用于初始化语句或 `useSource(init)` 初值 | 初始化后无需保留独立列 |
| 可在编译期确定的字面量或模块级常量 | 直接内联，无需独立列 |
| 运行时传入（含挂载时冻结的响应式快照）且后续仍需读取 | 存入只读初始化/冻结列，每个实例挂载时写入一次 |

## 6. 实现与验证清单

- [ ] **验证列表初始化**。覆盖省略参数、初始数组、重复初值和重新挂载。初始项当轮可见，后续更新不重复添加。拒绝初始项自带 ID 和普通初始化语句调用列表命令。挂载 Effect 发出的命令在下一轮生效。

- [ ] **验证 `useList` 与 `<For>`**。拒绝标量列表、缺少 `id` 的结构体和向 `add` 传入自定义 ID。验证 `add` 返回值与 `item.id`、`props.id` 一致，同一列表共享的 `remove` 脱离列表对象调用时能删除指定项。覆盖只读限制、相同初值的独立身份、同批新增后删除、清空后再新增、过期删除请求和 Hook 中发出的跨轮命令。验证删除其他项后，补位组件保留自身状态且不重新初始化。

- [ ] **验证暂存值的读写权限**。覆盖第 2.2 节的词法块规则、赋值前读取、条件表达式作为右值、无花括号的分支、分支提前返回、嵌套回调和重复调用的权限隔离，以及普通初始化语句、Memo 和模板求值中的非法访问。验证首次和后续写入均拒绝嵌在短路表达式、条件表达式或函数实参中的赋值。

- [ ] **验证挂载与更新互斥**。对内联条件分支和 `<For>` 列表项分别验证首次挂载与重新挂载。父级 prop 变化与子组件挂载同轮发生时，普通语句、Memo 和 Effect 按声明顺序各执行一次。验证初始化在轮首提交前完成时，提交的变化仍能触发更新。第 4.4 节示例的动态挂载在收敛后一次性提交终值 `1`，同步根挂载依次提交 `0`、`1`。

- [ ] **验证 Memo 语义级依赖追踪**。覆盖多层函数调用、同名变量遮蔽、重复读取、间接读写 `.next`，以及上游 Memo 结果不变时下游跳过重算。

- [ ] **对齐状态与 Hook 契约**：更新类型定义、编译器、运行时、示例和测试，覆盖同步暂存、Memo 自动依赖与 Effect 显式依赖。验证每个逻辑 Pass 走独立微任务（`swapAtomics() → applyListCommands() → executeSystems()`），收敛后统一执行一次 `beginCommit → commitHosts → endCommit → runCleanups → releaseStorage`，覆盖多 Pass 合并 Commit、跨 Pass `1 → 2 → 1` 归位与等值表达式零多余 `setHostProp`、`<If>` 跨 Pass 退出与 `true → false → true` 翻转。按第 3 节实现按需分配的上一轮值列，并验证无写入轮次和槽位复用时不会重复触发。

- [ ] **实现第 4.5 节的 Cleanup 语义**：提取清理函数，生成静态与动态子组件的卸载逻辑，验证每个实例只清理一次。覆盖依赖变化与卸载同轮发生时跳过整棵子树的 Hook、移除 Host 后清理及 Cleanup 读值。验证 Cleanup 不能直接或通过辅助函数、Props 回调写入响应式状态或提交列表命令。验证第 4.5.1 节中父级传入原子状态和 Memo 结果时，Cleanup 读取的两项值分别为 `1 0` 和 `2 0`。

- [ ] **全程序编译管线落地**。实现模块图加载、固定 System 数组生成和按物理行执行。验证静态兄弟、父子和不同循环的 System 顺序，不固定同一循环内不同实例的执行顺序。按第 5.1.1 节分别验证挂载、更新和同批卸载时的 Card1 → Panel → Card2 顺序，覆盖 Panel 只有初始化和清理代码的情况。

- [ ] **验证 Swap Remove 与 Host 排列**。删除非尾项并复用 ID，检查补位实体的状态、分支代际、回调、父子引用和 Cleanup，确认旧回调失效。覆盖 DOM 插入、删除、重排和嵌套列表，验证无序粒子可直接按物理行提交。

- [ ] **验证条件分支强制内联**。改变分支代码规模，验证第 5.1.4 节示例中每个迭代实例内的回调顺序保持不变。覆盖嵌套条件、分支内的 `<For>` 及循环后的静态组件，确认仅循环切分 System，分支退出时列表项随之卸载。

- [ ] **验证内联分支的代际隔离**。分别覆盖内层自行退出和外层退出但内层条件仍为真的情况。重新挂载后，首次挂载留下的定时器回调不能修改新实例的暂存值，新实例和仍存活的兄弟分支的回调应能正常写入。

### 极低优先级 TODO

- [ ] 增加编译期检查，禁止 Hook 读取同一组件中声明在该 Hook 之后的普通 JS 变量或响应式变量。按词法绑定定位声明并报告错误。

## 7. 杂项

### 7.1 增量更新 `x.update(fn)`

多个回调需要在同一轮内累加修改时，可以调用本地原子状态的 `x.update(fn)`。调用时，`prev` 取最新暂存值，计算结果经定宽转换后立即写回同一暂存列，下一轮统一提交。调用位置遵循第 2.2 节对写入的限制，Cleanup 中禁止调用 `x.update(fn)`。

**`x.update(fn)` 不声明 `x.next`，也不授予读取权限。** 直接读取 `x.next` 仍须满足第 2.2 节的词法块规则。

假设当前值和暂存值均为 0，同一轮内连续调用两次相同的回调。

| 每次回调执行的语句 | 第一次写入后 | 第二次写入后 | 下一轮的 `x` |
| --- | ---: | ---: | ---: |
| `x.next = x + 1` | 1 | 1 | 1 |
| `x.update(prev => prev + 1)` | 1 | 2 | 2 |

第 5.1.4 节的例子也可以用来验证增量更新。令 A 的回调执行 `x.update(prev => prev + 1)`，B 的回调执行 `x.update(prev => prev * 2)`。初值为 0 且 `show` 为真时，按 A1 → B1 → A2 → B2 写入，暂存值依次为 1、2、3、6，下一轮提交 6。
