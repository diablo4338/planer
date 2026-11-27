import type { TreeTask } from "./api/generated/models";

export type Row = { task: TreeTask; depth: number; branch: boolean };

export function visibleRows(
  tasks: readonly TreeTask[],
  expanded: ReadonlySet<string>,
): Row[] {
  const children = new Map<string | null, TreeTask[]>();
  const ids = new Set(tasks.map(({ id }) => id));
  for (const task of tasks) {
    const parent =
      task.parent_id && ids.has(task.parent_id) ? task.parent_id : null;
    const list = children.get(parent);
    if (list) list.push(task);
    else children.set(parent, [task]);
  }
  const stack = (children.get(null) ?? [])
    .map((task) => ({ task, depth: 0 }))
    .reverse();
  const rows: Row[] = [];
  while (stack.length) {
    const current = stack.pop()!;
    const nested = children.get(current.task.id);
    rows.push({ ...current, branch: !!nested?.length });
    if (nested && expanded.has(current.task.id)) {
      for (let index = nested.length - 1; index >= 0; index--) {
        stack.push({ task: nested[index], depth: current.depth + 1 });
      }
    }
  }
  return rows;
}
