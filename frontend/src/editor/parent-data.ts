import type { TreeTask } from "../api/generated/models";
import { visibleRows } from "../tree-data";

export function parentChoices(tasks: TreeTask[], excludedId?: string) {
  const blocked = new Set(excludedId ? [excludedId] : []);
  // visibleRows yields parents before descendants, even if the input is shuffled.
  return visibleRows(tasks, new Set(tasks.map(({ id }) => id))).filter(
    ({ task }) => {
      if (task.parent_id && blocked.has(task.parent_id)) blocked.add(task.id);
      return !blocked.has(task.id);
    },
  );
}

export function parentPath(byId: ReadonlyMap<string, TreeTask>, id: string) {
  const path: string[] = [];
  const visited = new Set<string>();
  let current = byId.get(id);
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    path.push(current.title);
    current = current.parent_id ? byId.get(current.parent_id) : undefined;
  }
  return path.reverse().join(" › ");
}
