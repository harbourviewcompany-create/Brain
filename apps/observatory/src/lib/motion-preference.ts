/** Optional presentation preferences must never block access to cognition. */
export type MotionMode = "auto" | "reduced" | "off";
const key = "brain-observatory-motion";

export function readMotionPreference(getStorage: () => Pick<Storage, "getItem">): MotionMode | null {
  try {
    const value = getStorage().getItem(key);
    return value === "auto" || value === "reduced" || value === "off" ? value : null;
  } catch {
    return null;
  }
}
export function writeMotionPreference(getStorage: () => Pick<Storage, "setItem">, mode: MotionMode): boolean {
  try {
    getStorage().setItem(key, mode);
    return true;
  } catch {
    return false;
  }
}
