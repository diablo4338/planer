import type { TreeTask } from "./api/generated/models";

export type Ownership = "mine" | "other";

export function taskOwnership(
  task: Pick<TreeTask, "author_id" | "assignee_id">,
  userId: string,
): Ownership {
  return (task.assignee_id ?? task.author_id) === userId ? "mine" : "other";
}
