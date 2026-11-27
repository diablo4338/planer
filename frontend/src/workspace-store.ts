import { createStore } from "zustand/vanilla";
import type { TaskScope } from "./api/generated/models";
import { readPreference, writePreference } from "./theme";

export type MobileTab = "tasks" | "calendar";
type Preferences = { scope: TaskScope; expanded: string[] };
type WorkspaceState = Preferences & {
  tab: MobileTab;
  selected: string | null;
  setScope: (scope: TaskScope) => void;
  toggle: (id: string) => void;
  expand: (ids: string[]) => void;
  setTab: (tab: MobileTab) => void;
  select: (id: string | null) => void;
};

const key = (userId: string) => `family-plan-workspace:${userId}`;

function readWorkspace(userId: string): Preferences {
  const fallback: Preferences = { scope: "my", expanded: [] };
  try {
    const data: unknown = JSON.parse(readPreference(key(userId)) ?? "null");
    if (!data || typeof data !== "object") return fallback;
    const value = data as Partial<Preferences>;
    return {
      scope: value.scope === "all" ? "all" : "my",
      expanded: Array.isArray(value.expanded)
        ? [...new Set(value.expanded.filter((id) => typeof id === "string"))]
        : [],
    };
  } catch {
    return fallback;
  }
}

export function createWorkspaceStore(userId: string) {
  return createStore<WorkspaceState>((set, get) => {
    function save(next: Partial<Preferences>) {
      set(next);
      const { scope, expanded } = get();
      writePreference(key(userId), JSON.stringify({ scope, expanded }));
    }
    return {
      ...readWorkspace(userId),
      tab: "tasks",
      selected: null,
      setScope: (scope) => save({ scope }),
      expand: (ids) =>
        save({ expanded: [...new Set([...get().expanded, ...ids])] }),
      toggle: (id) => {
        const ids = get().expanded;
        save({
          expanded: ids.includes(id)
            ? ids.filter((item) => item !== id)
            : [...ids, id],
        });
      },
      setTab: (tab) => set({ tab }),
      select: (selected) => set({ selected }),
    };
  });
}
