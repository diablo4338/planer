import type { TreeTask } from "./api/generated/models";
import type { Ownership } from "./task-ownership";

const ownershipLabels = {
  mine: "Моя задача",
  other: "Задача другого участника",
} satisfies Record<Ownership, string>;

export function OwnershipText({
  task,
  ownership,
}: {
  task: Pick<TreeTask, "assignee_id" | "assignee_name">;
  ownership: Ownership;
}) {
  if (ownership === "mine")
    return <span className="sr-only">{ownershipLabels.mine}</span>;

  const assignee = task.assignee_id
    ? task.assignee_name || "Имя недоступно"
    : "Не назначен";
  return (
    <span className="ownership-name" title={assignee}>
      <span className="sr-only">{ownershipLabels.other}: </span>
      {assignee}
    </span>
  );
}
