import type { TreeTask } from "../api/generated/models";

export function matchesAncestorPath(
  rows: readonly TreeTask[],
  id: string,
  path: readonly string[],
) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  let current = byId.get(id);
  for (let index = path.length - 1; index >= 0; index--) {
    if (current?.parent_id !== path[index]) return false;
    current = byId.get(path[index]);
  }
  return current?.parent_id === null;
}
