import type { TaskStatus } from "./api/generated/models";
import { Button } from "./components/ui/button";
import { errorMessage } from "./query";

import { taskText } from "./task-utils";

export function Status({
  status,
  compact = false,
}: {
  status: TaskStatus;
  compact?: boolean;
}) {
  return (
    <span className="task-status" data-status={status} data-compact={compact}>
      <span className="status-dot" aria-hidden="true" />
      <span className="status-label">{taskText[status]}</span>
    </span>
  );
}

export function ErrorNotice({
  error,
  retry,
}: {
  error: unknown;
  retry?: () => void;
}) {
  return (
    <div className="error-notice" role="alert">
      <p>{errorMessage(error)}</p>
      {retry && (
        <Button size="sm" variant="outline" onClick={retry}>
          Повторить
        </Button>
      )}
    </div>
  );
}
