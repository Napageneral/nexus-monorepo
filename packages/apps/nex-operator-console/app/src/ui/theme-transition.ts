import type { ThemeMode } from "./theme.ts";

export type ThemeTransitionContext = {
  element?: HTMLElement | null;
  pointerClientX?: number;
  pointerClientY?: number;
};

export type ThemeTransitionOptions = {
  nextTheme: ThemeMode;
  applyTheme: () => void;
  context?: ThemeTransitionContext;
  currentTheme?: ThemeMode | null;
};

type DocumentWithViewTransition = Document & {
  startViewTransition?: (callback: () => void) => { finished: Promise<void> };
};

function percent(position: number, extent: number) {
  const ratio = position / extent;
  const clamped = Number.isNaN(ratio) ? 0.5 : Math.max(0, Math.min(1, ratio));
  return `${clamped * 100}%`;
}

const cleanupThemeTransition = (root: HTMLElement) => {
  root.classList.remove("theme-transition");
  root.style.removeProperty("--theme-switch-x");
  root.style.removeProperty("--theme-switch-y");
};

export const startThemeTransition = ({
  nextTheme,
  applyTheme,
  context,
  currentTheme,
}: ThemeTransitionOptions) => {
  if (currentTheme === nextTheme) {
    return;
  }

  const doc = globalThis.document as DocumentWithViewTransition | undefined;
  if (!doc) {
    applyTheme();
    return;
  }

  const root = doc.documentElement;
  const hasWindow = typeof window !== "undefined";
  const reducedMotion = hasWindow && typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!doc.startViewTransition || reducedMotion) {
    applyTheme();
    cleanupThemeTransition(root);
    return;
  }

  let x = "50%";
  let y = "50%";
  if (context?.pointerClientX !== undefined && context?.pointerClientY !== undefined && hasWindow) {
    x = percent(context.pointerClientX, window.innerWidth);
    y = percent(context.pointerClientY, window.innerHeight);
  } else if (context?.element) {
    const rect = context.element.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0 && hasWindow) {
      x = percent(rect.left + rect.width / 2, window.innerWidth);
      y = percent(rect.top + rect.height / 2, window.innerHeight);
    }
  }

  root.style.setProperty("--theme-switch-x", x);
  root.style.setProperty("--theme-switch-y", y);
  root.classList.add("theme-transition");

  try {
    const transition = doc.startViewTransition?.(() => {
      applyTheme();
    });
    if (transition?.finished) {
      void transition.finished.finally(() => cleanupThemeTransition(root));
    } else {
      cleanupThemeTransition(root);
    }
  } catch {
    cleanupThemeTransition(root);
    applyTheme();
  }
};
