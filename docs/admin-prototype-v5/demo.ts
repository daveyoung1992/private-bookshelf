import { useState, type Dispatch, type SetStateAction } from "react";
const data = new Map<string, unknown>();
export function useDemo<T>(key: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const [value, update] = useState<T>(() => (data.has(key) ? (data.get(key) as T) : initial));
  return [
    value,
    (next) => {
      const prev = data.has(key) ? (data.get(key) as T) : value;
      const v = typeof next === "function" ? (next as (old: T) => T)(prev) : next;
      data.set(key, v);
      update(v);
    },
  ];
}
