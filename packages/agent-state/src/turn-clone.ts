import type { ChartArtifactView, EvidenceTableView } from "./turn-types.js";

/**
 * 递归移除对象、数组、`Map` 与 `Set` 的 `readonly` 修饰符，同时保持函数与内置对象类型不被错误展开。
 */
export type DeepMutable<T> =
  T extends (...args: never[]) => unknown
    ? T
    : T extends
          | Date
          | RegExp
          | Error
          | URL
          | URLSearchParams
          | ArrayBuffer
          | ArrayBufferView
          | Blob
          | FormData
          | WeakMap<object, unknown>
          | WeakSet<object>
          | Promise<unknown>
      ? T
      : T extends ReadonlyMap<infer K, infer V>
        ? Map<DeepMutable<K>, DeepMutable<V>>
        : T extends ReadonlySet<infer U>
          ? Set<DeepMutable<U>>
          : T extends readonly (infer U)[]
            ? number extends T["length"]
              ? Array<DeepMutable<U>>
              : { -readonly [K in keyof T]: DeepMutable<T[K]> }
            : T extends object
              ? { -readonly [K in keyof T]: DeepMutable<T[K]> }
              : T;

/**
 * 判断输入值是否为非数组、非内置对象（Date/RegExp/Map/Set/Error/URL/ArrayBuffer/View/Blob 等）的普通键值记录对象。
 * 兼容 Vue 3 Proxy 与跨 realm 对象。
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  if (
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof Map ||
    value instanceof Set ||
    value instanceof Error ||
    value instanceof URL ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    (typeof Blob !== "undefined" && value instanceof Blob) ||
    (typeof URLSearchParams !== "undefined" && value instanceof URLSearchParams) ||
    (typeof FormData !== "undefined" && value instanceof FormData)
  ) {
    return false;
  }
  return true;
}

/**
 * 纯 JS 递归深拷贝（避免 `structuredClone` 在 Vue 3 `Proxy` 上抛出 DataCloneError）：
 * - 使用 `WeakMap` 防止循环引用导致栈溢出；
 * - 支持 `Date`、`RegExp`（保留 `lastIndex`）、`Error`（保留 `name`/`message`/`stack`/`cause` 与自定义自有属性）、
 *   `URL`、`URLSearchParams`、`ArrayBuffer`、`ArrayBufferView`（`DataView`/TypedArray/Buffer 独立缓冲副本）、
 *   `Map`、`Set`、数组、普通对象及 `Object.create(null)` 空原型对象；
 * - `Blob`/`FormData`/`WeakMap`/`WeakSet`/`Promise` 等不可克隆内置对象按引用透传；
 * - 通过 `Object.defineProperty` 写入键并跳过 `__proto__`，彻底防止原型链污染。
 */
export function deepClone<T>(value: T, seen: WeakMap<object, unknown> = new WeakMap()): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  const obj = value as unknown as object;
  const cached = seen.get(obj);
  if (cached !== undefined) {
    return cached as T;
  }
  if (
    (typeof Blob !== "undefined" && value instanceof Blob) ||
    (typeof FormData !== "undefined" && value instanceof FormData) ||
    value instanceof WeakMap ||
    value instanceof WeakSet ||
    value instanceof Promise
  ) {
    return value;
  }
  if (value instanceof Date) {
    return new Date(value.getTime()) as unknown as T;
  }
  if (value instanceof RegExp) {
    const copy = new RegExp(value.source, value.flags);
    copy.lastIndex = value.lastIndex;
    return copy as unknown as T;
  }
  if (value instanceof Error) {
    const errCopy = new Error(value.message);
    errCopy.name = value.name;
    if (value.stack !== undefined) {
      errCopy.stack = value.stack;
    }
    seen.set(obj, errCopy);
    if ("cause" in value && (value as { cause?: unknown }).cause !== undefined) {
      Object.defineProperty(errCopy, "cause", {
        value: deepClone((value as { cause?: unknown }).cause, seen),
        enumerable: false,
        writable: true,
        configurable: true
      });
    }
    for (const key of Object.keys(value)) {
      if (
        key === "__proto__" ||
        key === "name" ||
        key === "message" ||
        key === "stack" ||
        key === "cause"
      ) {
        continue;
      }
      Object.defineProperty(errCopy, key, {
        value: deepClone((value as unknown as Record<string, unknown>)[key], seen),
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    return errCopy as unknown as T;
  }
  if (value instanceof URL) {
    return new URL(value.href) as unknown as T;
  }
  if (typeof URLSearchParams !== "undefined" && value instanceof URLSearchParams) {
    return new URLSearchParams(value) as unknown as T;
  }
  if (value instanceof ArrayBuffer) {
    return value.slice(0) as unknown as T;
  }
  if (ArrayBuffer.isView(value)) {
    const bufCopy = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
    if (value instanceof DataView) {
      return new DataView(bufCopy) as unknown as T;
    }
    if (
      typeof (value as { subarray?: unknown }).subarray === "function" &&
      value.constructor.name !== "Buffer"
    ) {
      const ctor = value.constructor as new (buffer: ArrayBufferLike) => ArrayBufferView;
      return new ctor(bufCopy) as unknown as T;
    }
    return new Uint8Array(bufCopy) as unknown as T;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = new Array(value.length);
    seen.set(obj, out);
    for (let i = 0; i < value.length; i += 1) {
      out[i] = deepClone(value[i], seen);
    }
    return out as unknown as T;
  }
  if (value instanceof Map) {
    const out = new Map<unknown, unknown>();
    seen.set(obj, out);
    for (const [k, v] of value.entries()) {
      out.set(deepClone(k, seen), deepClone(v, seen));
    }
    return out as unknown as T;
  }
  if (value instanceof Set) {
    const out = new Set<unknown>();
    seen.set(obj, out);
    for (const item of value.values()) {
      out.add(deepClone(item, seen));
    }
    return out as unknown as T;
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> =
    Object.getPrototypeOf(src) === null ? (Object.create(null) as Record<string, unknown>) : {};
  seen.set(obj, out);
  for (const key of Object.keys(src)) {
    // 跳过 __proto__ 防止下游朴素浅拷贝意外触发原型链污染
    if (key === "__proto__") {
      continue;
    }
    Object.defineProperty(out, key, {
      value: deepClone(src[key], seen),
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return out as T;
}

/**
 * 轻量可变深克隆（Vue 3 `Proxy` 安全、防循环引用与 `__proto__` 原型污染），
 * 产出解除 `readonly` 约束的可变副本供第三方库（如 ECharts `setOption`、表格组件）直接消费。
 */
export function cloneMutable<T>(value: T): DeepMutable<T> {
  return deepClone(value) as DeepMutable<T>;
}

/**
 * 将只读 `ChartArtifactView.option` 深克隆为可变 `Record<string, unknown>`（非普通对象回退 `{}`），
 * 便于直接传入 ECharts `setOption` 等需要原地修改配置对象的渲染库。
 */
export function toMutableChartOption(chart: ChartArtifactView): Record<string, unknown> {
  return isPlainRecord(chart.option) ? cloneMutable(chart.option) : {};
}

/**
 * 将只读 `EvidenceTableView<TMeta>` 深克隆为完全可变副本（保留可选 `TMeta` 泛型结构）。
 */
export function toMutableEvidenceTable<
  TMeta extends Record<string, unknown> = Record<string, unknown>
>(table: EvidenceTableView<TMeta>): DeepMutable<EvidenceTableView<TMeta>> {
  return cloneMutable(table);
}
