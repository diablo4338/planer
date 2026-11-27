import { useEffect, useState } from "react";

export const themes = {
  system: "Системная",
  light: "Светлая",
  dark: "Тёмная",
} as const;
export type Theme = keyof typeof themes;

export function readPreference(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writePreference(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Preferences remain available in memory.
  }
}

export function useTheme() {
  const [theme, selectTheme] = useState<Theme>(() => {
    const value = readPreference("family-plan-theme");
    return value === "light" || value === "dark" ? value : "system";
  });

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    function apply() {
      const dark = theme === "dark" || (theme === "system" && media.matches);
      const root = document.documentElement;
      root.classList.toggle("dark", dark);
      root.style.colorScheme = dark ? "dark" : "light";
      document
        .querySelector('meta[name="theme-color"]')
        ?.setAttribute("content", dark ? "#15181f" : "#f5f7fa");
    }
    apply();
    if (theme !== "system") return;
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [theme]);

  function setTheme(next: Theme) {
    writePreference("family-plan-theme", next);
    selectTheme(next);
  }
  return { theme, setTheme };
}
