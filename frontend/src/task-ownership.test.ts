import { expect, test } from "vitest";
import { taskOwnership } from "./task-ownership";

test.each([
  ["other", "viewer", "mine"],
  ["viewer", null, "mine"],
  ["viewer", "other", "other"],
  ["other", null, "other"],
  ["other", "third", "other"],
] as const)(
  "ownership for author %s and assignee %s is %s",
  (author_id, assignee_id, ownership) => {
    expect(taskOwnership({ author_id, assignee_id }, "viewer")).toBe(ownership);
  },
);
