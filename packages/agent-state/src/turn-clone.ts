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
 * - 支持 `Date`、`RegExp`、`Map`、`Set`、数组与普通对象；
 * - 通过 `Object.defineProperty` 写入键，彻底防止 `__proto__` 原型污染。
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
  if (value instanceof Date) {
    return new Date(value.getTime()) as unknown as T;
  }
  if (value instanceof RegExp) {
    return new RegExp(value.source, value.flags) as unknown as T;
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
  const out: Record<string, unknown> = {};
  seen.set(obj, out);
  for (const key of Object.keys(src)) {
    Object.defineProperty(out, key, {
      value: deepClone(src[key], seen),
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return out as T;
}
