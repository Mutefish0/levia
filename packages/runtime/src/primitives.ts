// ============================================================================
// Pure Fixed-Width Scalar Types (describe bit-width only, NOT reactivity)
// ============================================================================

export type bool = boolean;
export type i8 = number;
export type u8 = number;
export type i32 = number;
export type u32 = number;
export type f32 = number;
export type f64 = number;
export type i64 = bigint;
export type u64 = bigint;

export type ScalarValue =
  | bool
  | i8
  | u8
  | i32
  | u32
  | f32
  | f64
  | i64
  | u64
  | string;

export type RecordValue = {
  readonly [key: string]: ScalarValue;
};

export type StateValue = ScalarValue | object;

type WidenScalar<T> = T extends boolean
  ? boolean
  : T extends number
    ? number
    : T extends string
      ? string
      : T extends bigint
        ? bigint
        : T;

export type WidenStateValue<T extends StateValue> = [T] extends [ScalarValue]
  ? WidenScalar<T>
  : {
      -readonly [K in keyof T]: T[K] extends ScalarValue
        ? WidenScalar<T[K]>
        : T[K];
    };

/**
 * 校验类型 T 是否为合法的 useState 值类型：标量或 1 层扁平记录对象
 * （禁止 2 层嵌套对象、数组、函数、空对象；同时兼容 type 与 interface）。
 */
export type ValidStateValue<T> = [T] extends [ScalarValue]
  ? T
  : T extends readonly unknown[] | ((...args: any[]) => any)
    ? never
    : keyof T extends never
      ? never
      : T extends { readonly [K in keyof T]: ScalarValue }
        ? T
        : never;

// ============================================================================
// Reactive Column References & Writable Sources
// ============================================================================

declare const __leviaReactive: unique symbol;

type ReactiveScalar<T extends ScalarValue> = T & {
  readonly [__leviaReactive]: T;
};

/**
 * 只读响应式列引用（类似指向某张 Archetype 表某列或一组记录列的编译期指针）：
 * - 标量类型直接读取得到本轮已提交的当前值（可参与运算，无需 .value）
 * - 1 层记录类型的每个字段均为只读 Reactive<T[K]>，整体也可作为 useEffect 依赖
 * - 可作为 useEffect 依赖，并由 useMemo 自动追踪
 */
export type Reactive<T extends StateValue> = [T] extends [ScalarValue]
  ? ReactiveScalar<T>
  : {
      readonly [K in keyof T]: T[K] extends ScalarValue
        ? ReactiveScalar<T[K]>
        : never;
    } & {
      readonly [__leviaReactive]: T;
    };

/**
 * 状态写入函数（useState<T> 返回元组的第二项）：
 * - `setValue(next)` 将值暂存到下一轮提交（全量替换，不支持局部 patch）
 * - `setValue((staged) => ...)` 基于当前最新暂存值做增量更新
 * - 直接调用或跨组件 / Context 透传时零闭包展开；逃逸给外部 API 时按需每行缓存一次并保持 `===` 引用稳定
 */
export type StateSetter<T extends StateValue> = (
  next: T | ((staged: T) => T),
) => void;

export type AnyReactive = {
  readonly [__leviaReactive]: unknown;
};

/**
 * Unwraps `Reactive<T>` at JSX call sites so callers can pass either a `Reactive<T>`
 * reference or a plain/computed `T` expression (including literals), while preserving
 * strict `Reactive<T>` branding inside the component body (e.g. for `useEffect` deps).
 */
export type ReactiveInput<V> = V extends { readonly [__leviaReactive]: infer T }
  ? V | T
  : V;

/**
 * Backend-agnostic JSX `LibraryManagedAttributes` helper for Levia JSX runtimes.
 */
export type LeviaManagedAttributes<P> = {
  [K in keyof P]: ReactiveInput<P[K]>;
};

type Dependencies = readonly [AnyReactive, ...AnyReactive[]];

// ============================================================================
// Dynamic List Primitives (initial data is fixed-width, frozen on creation)
// ============================================================================

export type ListItemConstraint = {
  readonly [key: string]: ScalarValue;
} & { readonly id?: never };

export type ListItemInput<T extends ListItemConstraint> = {
  readonly [K in Exclude<keyof T, "id">]: T[K];
} & { readonly id?: never };

export type ReadonlyListItem<T extends ListItemConstraint> = {
  readonly id: number;
} & {
  readonly [K in keyof T]: T[K];
};

export interface ListController<T extends ListItemConstraint>
  extends Iterable<ReadonlyListItem<T>> {
  readonly length: number;
  at(index: number): ReadonlyListItem<T> | undefined;
  add(value: ListItemInput<T>): number;
  remove(id: number): void;
  swap(idA: number, idB: number): void;
  clear(): void;
}

/**
 * 编译期原语：声明本地定宽状态列（标量或 1 层扁平记录对象），返回 [当前已提交值, 写入函数]。
 */
export function useState<T extends StateValue>(
  _initialValue: ValidStateValue<T>,
): [Reactive<WidenStateValue<T>>, StateSetter<WidenStateValue<T>>] {
  throw new Error(
    "[Levia] useState<T>() is a compile-time primitive and must be compiled by @levia/compiler.",
  );
}

/**
 * 编译期原语：声明纯派生值（标量或 1 层扁平记录对象），编译器沿符号绑定和调用链静态收集依赖。
 */
export function useMemo<T extends StateValue>(
  _fn: () => ValidStateValue<T>,
): Reactive<WidenStateValue<T>> {
  throw new Error(
    "[Levia] useMemo<T>() is a compile-time primitive and must be compiled by @levia/compiler.",
  );
}

/**
 * 编译期原语：声明显式非空依赖驱动的副作用。
 */
export function useEffect(_fn: () => void, _deps: Dependencies): void {
  throw new Error(
    "[Levia] useEffect() is a compile-time primitive and must be compiled by @levia/compiler.",
  );
}

/**
 * 编译期原语：声明管理列表项增删与初始数据的定长结构体列表。
 */
export function useList<T extends ListItemConstraint>(
  _initialItems?: readonly ListItemInput<T>[],
): ListController<T> {
  throw new Error(
    "[Levia] useList<T>() is a compile-time primitive and must be compiled by @levia/compiler.",
  );
}

/**
 * 编译期原语：声明与组件生命周期绑定的外部资源。
 * - `create()` 在挂载或 `<If>` 分支进入时同步执行一次，返回值 `T` 存入只读 `ref` 列（不经 Proxy 包装）。
 * - `dispose(resource)` 在卸载或 `<If>` 分支退出时按声明逆序（LIFO）内联执行（零闭包分配，对响应式状态和列表只读）。
 */
export function useResource<T>(
  _create: () => T,
  _dispose: (resource: T) => void,
): T {
  throw new Error(
    "[Levia] useResource() is a compile-time primitive and must be compiled by @levia/compiler.",
  );
}

/**
 * 编译期控制流组件：为动态列表建立独立子表与算子切分边界。
 * 第二参数 `index` 为当前项在列表中的实时下标（随 add / remove / swap 自动同步）。
 */
export function List<T extends ListItemConstraint>(_props: {
  of: ListController<T>;
  children: (item: ReadonlyListItem<T>, index: number) => unknown;
}): any {
  throw new Error(
    "[Levia] <List> is a compile-time component and must be compiled by @levia/compiler.",
  );
}

// ============================================================================
// Compile-Time Context Primitives (1-level flat record, Static + Reactive<T>)
// ============================================================================

export interface Context<T extends Record<string, unknown>> {
  readonly Provider: (props: T & { children?: unknown }) => any;
}

/**
 * 编译期原语：声明跨层级 Context（1 层扁平对象，支持静态字段、回调与 Reactive<T> 列引用）。
 */
export function createContext<T extends Record<string, unknown>>(): Context<T> {
  throw new Error(
    "[Levia] createContext<T>() is a compile-time primitive and must be compiled by @levia/compiler.",
  );
}

/**
 * 编译期原语：消费最近祖先 <Ctx.Provider> 提供的 Context（支持整对象绑定或 1 层解构）。
 */
export function useContext<T extends Record<string, unknown>>(
  _ctx: Context<T>,
): T {
  throw new Error(
    "[Levia] useContext() is a compile-time primitive and must be compiled by @levia/compiler.",
  );
}
