"""Run targeted mutants in a disposable local copy of the backend."""

import json
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory

PERMISSIONS = "tests/test_permission_audit.py"
TRANSACTIONS = "tests/test_transaction_audit.py"
DOMAIN = "tests/test_domain_audit.py"
TASKS = "app/tasks.py"
MODELS = "app/models.py"


@dataclass(frozen=True)
class Mutant:
    name: str
    original: str
    replacement: str
    selectors: tuple[str, ...]
    path: str = TASKS


MUTANTS = (
    Mutant(
        "owner-fallback-and-to-or",
        "actor_id == (task.assignee_id or task.author_id)",
        "actor_id == task.author_id or actor_id == task.assignee_id",
        (f"{PERMISSIONS}::test_combined_assignment_changes_are_atomic",),
    ),
    Mutant(
        "remove-author-assignment-check",
        "actor_id in (task.author_id, task.assignee_id)",
        "actor_id == task.assignee_id",
        (f"{PERMISSIONS}::test_full_permission_matrix", "-k", "assign"),
    ),
    Mutant(
        "remove-current-assignee-assignment-check",
        "actor_id in (task.author_id, task.assignee_id)",
        "actor_id == task.author_id",
        (f"{PERMISSIONS}::test_full_permission_matrix", "-k", "reassign"),
    ),
    Mutant(
        "authorize-after-reassignment",
        "        permissions = task_permissions(task, self.actor_id)\n"
        "        if changes.keys()",
        "        if 'assignee_id' in changes:\n"
        "            task.assignee_id = changes['assignee_id']\n"
        "        permissions = task_permissions(task, self.actor_id)\n"
        "        if changes.keys()",
        (f"{PERMISSIONS}::test_combined_assignment_changes_are_atomic",),
    ),
    Mutant(
        "remove-self-parent-validation",
        "        if parent_id == task_id:\n"
        '            raise InvalidTask("A task cannot be its own parent")\n',
        "",
        (f"{DOMAIN}::test_failed_moves_and_cross_project_moves_keep_committed_graph",),
    ),
    Mutant(
        "remove-descendant-validation",
        "        if task_id in ids:\n"
        '            raise InvalidTask("A task cannot '
        'be moved below its descendant")\n',
        "",
        (f"{DOMAIN}::test_failed_moves_and_cross_project_moves_keep_committed_graph",),
    ),
    Mutant(
        "remove-hierarchy-lock",
        "        self.session.execute(select("
        "func.pg_advisory_xact_lock(HIERARCHY_LOCK_KEY)))\n",
        "",
        (f"{TRANSACTIONS}::test_concurrent_hierarchy_graph[two-roots]",),
    ),
    Mutant(
        "remove-expected-version-check",
        "        if task.version != expected_version:\n"
        '            raise TaskConflict("Task version is stale")\n',
        "",
        ("tests/test_task_writes.py::test_stale_updates_and_duplicate_creation",),
    ),
    Mutant(
        "remove-orm-version-predicate",
        '"version_id_col": version, ',
        "",
        (f"{TRANSACTIONS}::test_orm_version_predicate_rejects_stale_flush",),
        path=MODELS,
    ),
    Mutant(
        "remove-status-history",
        "        self.session.add(\n            TaskStatusHistory(\n"
        "                task_id=task.id,\n                actor_id=self.actor_id,\n"
        "                old_status=previous,\n                new_status=target,\n"
        "            )\n        )\n",
        "",
        ("tests/test_task_writes.py::test_all_status_transitions_and_history",),
    ),
    Mutant(
        "my-unassigned-and-to-or",
        "and_(Task.assignee_id.is_(None), Task.author_id == actor_id)",
        "or_(Task.assignee_id.is_(None), Task.author_id == actor_id)",
        ("tests/test_task_reads.py::test_scopes_preserve_only_required_ancestors",),
    ),
    Mutant(
        "commit-status-before-history",
        "        self.session.add(\n            TaskStatusHistory(",
        '        self.session.flush()\n        self.session.execute(text("COMMIT"))\n'
        "        self.session.add(\n            TaskStatusHistory(",
        (
            f"{TRANSACTIONS}::test_transition_and_history_never_partially_commit[history-insert]",
        ),
    ),
    Mutant(
        "allow-autoflush-before-authorization",
        "        if self.session.new or self.session.dirty or self.session.deleted:\n"
        '            raise RuntimeError("Task service requires a clean ORM session")\n',
        "",
        (
            f"{TRANSACTIONS}::test_pending_orm_changes_cannot_autoflush_before_authorization",
        ),
    ),
    Mutant(
        "allow-driver-autocommit",
        "        if driver is None or driver.autocommit:\n"
        '            raise RuntimeError("Task writes require '
        'a database transaction")\n',
        "",
        (f"{TRANSACTIONS}::test_write_rejects_driver_autocommit",),
    ),
)


def run_tests(
    root: Path, selectors: tuple[str, ...]
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-m", "pytest", "-q", "-W", "error", *selectors],
        cwd=root,
        check=False,
        capture_output=True,
        text=True,
        timeout=60,
    )


def evaluate(root: Path, mutant: Mutant) -> dict[str, object]:
    path = root / mutant.path
    original_file = path.read_text(encoding="utf-8")
    if original_file.count(mutant.original) != 1:
        raise RuntimeError(f"Mutation anchor is ambiguous or missing for {mutant.name}")
    modified = original_file.replace(mutant.original, mutant.replacement, 1)
    compile(modified, str(path), "exec")
    path.write_text(modified, encoding="utf-8")
    try:
        run = run_tests(root, mutant.selectors)
    finally:
        path.write_text(original_file, encoding="utf-8")

    failures = re.findall(r"^FAILED (.+)$", run.stdout, re.MULTILINE)
    if run.returncode == 0:
        result = "survived"
    elif run.returncode == 1 and failures:
        result = "killed"
    else:
        raise RuntimeError(
            f"Invalid run for {mutant.name}:\n{run.stdout}\n{run.stderr}"
        )
    print(f"{mutant.name}: {result}", flush=True)
    return {"name": mutant.name, "result": result, "failed_tests": failures}


def main(report: Path, mutants: tuple[Mutant, ...] = MUTANTS) -> int:
    source = Path(__file__).resolve().parents[1]
    with TemporaryDirectory(prefix="family-plan-mutations-") as directory:
        root = Path(directory)
        for item in ("app", "tests", "migrations"):
            shutil.copytree(
                source / item, root / item, ignore=shutil.ignore_patterns("__pycache__")
            )
        for item in ("pyproject.toml", "alembic.ini"):
            shutil.copyfile(source / item, root / item)
        baseline = run_tests(root, ())
        if baseline.returncode != 0:
            raise RuntimeError(
                f"Unmutated copy failed:\n{baseline.stdout}\n{baseline.stderr}"
            )
        results = [evaluate(root, mutant) for mutant in mutants]
    report.write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
    return int(any(item["result"] != "killed" for item in results))


if __name__ == "__main__":
    sys.exit(main(Path(sys.argv[1])))
