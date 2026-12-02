import { useEffect, useState, useSyncExternalStore } from "react";

let quiet = false;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit() {
  document.documentElement.toggleAttribute("data-quiet", quiet);
  listeners.forEach(listener => listener());
}

export function setQuietMode(value: boolean) {
  quiet = value;
  emit();
}

export function useQuietMode() {
  return useSyncExternalStore(subscribe, () => quiet, () => quiet);
}

export function useSystemReducedMotion() {
  const [reduced, setReduced] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return reduced;
}

export function MotionControl() {
  const quiet = useQuietMode();
  const systemReduced = useSystemReducedMotion();
  const reduced = quiet || systemReduced;
  return (
    <button
      className="motion-control"
      type="button"
      aria-pressed={reduced}
      disabled={systemReduced}
      onClick={() => setQuietMode(!quiet)}
    >
      {systemReduced ? "已跟随系统减少动效" : quiet ? "恢复动效" : "减少动效"}
    </button>
  );
}
