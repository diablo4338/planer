from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from functools import partial
from queue import Queue
from time import monotonic, sleep
from uuid import UUID, uuid4

import pytest
from sqlalchemy import func, select, text
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.orm.exc import StaleDataError

from app.models import Task, TaskStatus
from app.task_inputs import TaskCreate, TaskPatch
from app.tasks import InvalidTask, TaskConflict, TaskPermissionDenied, TaskService
from tests.conftest import Actors
from tests.test_permission_audit import snapshot

pytestmark = pytest.mark.postgres


def wait_for_worker(
    executor: ThreadPoolExecutor,
    observer: Session,
    database: sessionmaker[Session],
    operation: Callable[[Session], object],
    lock_type: str,
) -> Future[None]:
    pids: Queue[int] = Queue()

    def run() -> None:
        with database.begin() as session:
            pid = session.scalar(select(func.pg_backend_pid()))
            assert isinstance(pid, int)
            pids.put(pid)
            operation(session)

    worker = executor.submit(run)
    pid = pids.get(timeout=5)
    assert pid != observer.scalar(select(func.pg_backend_pid()))
    waiting = text(
        "SELECT EXISTS (SELECT 1 FROM pg_locks "
        "WHERE pid = :pid AND locktype = :kind AND NOT granted)"
    )
    deadline = monotonic() + 5
    while not observer.scalar(waiting, {"pid": pid, "kind": lock_type}):
        if worker.done():
            worker.result()
            pytest.fail("Worker unexpectedly finished without waiting for the lock")
        assert monotonic() < deadline, f"Worker never waited on {lock_type}"
        sleep(0.01)
    return worker


def seed(
    database: sessionmaker[Session],
    actor: UUID,
    parents: tuple[int | None, ...],
    assignee: UUID | None = None,
) -> list[UUID]:
    ids = [uuid4() for _ in parents]
    with database.begin() as session:
        service = TaskService(session, actor)
        for task_id, parent in zip(ids, parents, strict=True):
            service.create(
                TaskCreate(
                    id=task_id,
                    title="Task",
                    parent_id=ids[parent] if parent is not None else None,
                    assignee_id=assignee,
                )
            )
    return ids


def committed_graph(database: sessionmaker[Session]) -> dict[UUID, UUID | None]:
    with database.begin() as session:
        graph = {
            key: parent
            for key, parent in session.execute(select(Task.id, Task.parent_id))
        }
    for task_id in graph:
        path: set[UUID] = set()
        current: UUID | None = task_id
        while current is not None:
            assert current not in path, f"Cycle at {current}"
            path.add(current)
            current = graph[current]
    return graph


@pytest.mark.parametrize(
    ("parents", "moves", "rejected"),
    [
        ((None, None), ((0, 1), (1, 0)), 1),
        ((None, None, None), ((0, 1), (1, 2), (2, 0)), 1),
        ((None, 0, None, 1), ((3, 2), (0, 3), (2, 0)), 1),
        ((None, None, None, None), ((0, 1), (2, 3)), 0),
    ],
    ids=("two-roots", "three-roots", "ancestor-and-descendant", "valid-moves"),
)
def test_concurrent_hierarchy_graph(
    database: sessionmaker[Session],
    actors: Actors,
    parents: tuple[int | None, ...],
    moves: tuple[tuple[int, int], ...],
    rejected: int,
) -> None:
    ids = seed(database, actors.author, parents)

    def move(session: Session, pair: tuple[int, int]) -> None:
        source, target = pair
        TaskService(session, actors.author).update(
            ids[source], 1, TaskPatch(parent_id=ids[target])
        )

    with ThreadPoolExecutor(max_workers=len(moves) - 1) as executor:
        with database.begin() as session:
            move(session, moves[0])
            waiting = [
                wait_for_worker(
                    executor,
                    session,
                    database,
                    partial(move, pair=pair),
                    "advisory",
                )
                for pair in moves[1:]
            ]
        accepted = [moves[0]]
        for pair, worker in zip(moves[1:], waiting, strict=True):
            try:
                worker.result(timeout=10)
            except InvalidTask as error:
                assert "descendant" in str(error)
            else:
                accepted.append(pair)

    assert len(moves) - len(accepted) == rejected
    expected = {
        key: ids[parent] if parent is not None else None
        for key, parent in zip(ids, parents, strict=True)
    }
    for source, target in accepted:
        expected[ids[source]] = ids[target]
    assert committed_graph(database) == expected


@pytest.mark.parametrize("database_error", (False, True))
def test_hierarchy_lock_released_when_first_transaction_aborts(
    database: sessionmaker[Session],
    actors: Actors,
    database_error: bool,
) -> None:
    left, right = seed(database, actors.author, (None, None))
    before = snapshot(database, actors.author, left)

    class Abort(Exception):
        pass

    def move_right(session: Session) -> Task:
        return TaskService(session, actors.author).update(
            right, 1, TaskPatch(parent_id=left)
        )

    failure = DBAPIError if database_error else Abort
    with ThreadPoolExecutor(max_workers=1) as executor:
        with pytest.raises(failure), database.begin() as session:
            TaskService(session, actors.author).update(
                left, 1, TaskPatch(parent_id=right)
            )
            worker = wait_for_worker(
                executor, session, database, move_right, "advisory"
            )
            if database_error:
                session.execute(text("SELECT 1 / 0"))
            raise Abort
        worker.result(timeout=10)

    assert committed_graph(database) == {left: None, right: left}
    assert snapshot(database, actors.author, left) == before


@pytest.mark.parametrize(
    "operation",
    (
        "different-field",
        "same-row-parent",
        "assignment-then-stale-content",
        "assignment-then-former-content",
        "assignment-then-status",
        "content-then-author-assignment",
        "status-then-status",
    ),
)
def test_overlapping_writes_validate_committed_version_and_actor(
    database: sessionmaker[Session],
    actors: Actors,
    operation: str,
) -> None:
    assigned = (
        operation.startswith("assignment")
        or operation == "content-then-author-assignment"
    )
    task_id, left, right = seed(
        database,
        actors.author,
        (None, None, None),
        actors.assignee if assigned else None,
    )
    owner = actors.assignee if assigned else actors.author
    before, _ = snapshot(database, actors.author, task_id)
    first_fields: dict[str, object]
    if operation.startswith("assignment"):
        first_fields = {"assignee_id": actors.outsider}
        first_actor = actors.author
    elif operation == "same-row-parent":
        first_fields = {"parent_id": left}
        first_actor = owner
    elif operation == "status-then-status":
        first_fields = {"status": TaskStatus.IN_PROGRESS}
        first_actor = owner
    else:
        first_fields = {"title": "First write"}
        first_actor = owner

    def second(session: Session) -> object:
        service = TaskService(session, owner)
        # Prime the identity map with the old row while the first write is uncommitted.
        cached = service.get(task_id)
        assert cached.version == 1
        if operation in ("assignment-then-status", "status-then-status"):
            return service.transition(task_id, 1, TaskStatus.DONE)
        if operation == "content-then-author-assignment":
            return TaskService(session, actors.author).update(
                task_id, 1, TaskPatch(assignee_id=None)
            )
        if operation == "same-row-parent":
            return service.update(task_id, 1, TaskPatch(parent_id=right))
        version = 2 if operation == "assignment-then-former-content" else 1
        return service.update(
            task_id, version, TaskPatch(description="Must not persist")
        )

    with ThreadPoolExecutor(max_workers=1) as executor:
        with database.begin() as session:
            first = TaskService(session, first_actor)
            if operation == "status-then-status":
                first.transition(task_id, 1, TaskStatus.IN_PROGRESS)
            else:
                first.update(task_id, 1, TaskPatch.model_validate(first_fields))
            kind = "advisory" if operation == "same-row-parent" else "transactionid"
            worker = wait_for_worker(executor, session, database, second, kind)
        failure = (
            TaskPermissionDenied
            if operation == "assignment-then-former-content"
            else TaskConflict
        )
        with pytest.raises(failure):
            worker.result(timeout=10)

    after, history = snapshot(database, actors.author, task_id)
    assert after["updated_at"] != before["updated_at"]
    assert after == before | first_fields | {
        "version": 2,
        "updated_at": after["updated_at"],
    }
    if operation == "status-then-status":
        assert len(history) == 1
        assert history[0][1:5] == (
            task_id,
            owner,
            TaskStatus.OPEN,
            TaskStatus.IN_PROGRESS,
        )
    else:
        assert history == []
    assert committed_graph(database)[task_id] == after["parent_id"]


@pytest.mark.parametrize("pending", ("changed", "inserted", "deleted"))
@pytest.mark.parametrize("read_first", (False, True))
def test_pending_orm_changes_cannot_autoflush_before_authorization(
    database: sessionmaker[Session],
    actors: Actors,
    pending: str,
    read_first: bool,
) -> None:
    [task_id] = seed(database, actors.author, (None,), actors.assignee)
    before = snapshot(database, actors.author, task_id)
    with database() as session:
        service = TaskService(session, actors.author)
        task = service.get(task_id)
        if pending == "changed":
            task.assignee_id = actors.author
        elif pending == "inserted":
            session.add(
                Task(
                    id=uuid4(),
                    author_id=actors.author,
                    title="Bypass",
                    create_fingerprint="0" * 64,
                )
            )
        else:
            session.delete(task)
        with pytest.raises(RuntimeError, match="clean ORM session"):
            if read_first:
                service.get(task_id)
            else:
                service.update(task_id, 1, TaskPatch(title="Bypass"))

        # The rejected call did not flush even within its own transaction.
        row = (
            session.connection()
            .execute(select(Task.assignee_id, Task.version).where(Task.id == task_id))
            .one()
        )
        assert tuple(row) == (actors.assignee, 1)
        assert session.connection().scalar(select(func.count()).select_from(Task)) == 1
        session.rollback()
    assert snapshot(database, actors.author, task_id) == before


@pytest.mark.parametrize("operation", ("create", "update", "transition"))
def test_write_rejects_driver_autocommit(
    database: sessionmaker[Session],
    actors: Actors,
    operation: str,
) -> None:
    [task_id] = seed(database, actors.author, (None,))
    before = snapshot(database, actors.author, task_id)
    new_id = uuid4()
    with database.begin() as session:
        session.connection(execution_options={"isolation_level": "AUTOCOMMIT"})
        service = TaskService(session, actors.author)
        with pytest.raises(RuntimeError, match="database transaction"):
            if operation == "create":
                service.create(TaskCreate(id=new_id, title="Autocommit"))
            elif operation == "update":
                service.update(task_id, 1, TaskPatch(title="Autocommit"))
            else:
                service.transition(task_id, 1, TaskStatus.DONE)
    assert snapshot(database, actors.author, task_id) == before
    assert committed_graph(database) == {task_id: None}


def test_hierarchy_fails_closed_at_repeatable_read(
    database: sessionmaker[Session],
    actors: Actors,
) -> None:
    [task_id] = seed(database, actors.author, (None,))
    before = snapshot(database, actors.author, task_id)
    with database.begin() as session:
        session.connection(execution_options={"isolation_level": "REPEATABLE READ"})
        with pytest.raises(RuntimeError, match="READ COMMITTED"):
            TaskService(session, actors.author).update(
                task_id, 1, TaskPatch(parent_id=None)
            )
    assert snapshot(database, actors.author, task_id) == before


@pytest.mark.parametrize(
    "failure", ("task-update", "history-insert", "caller-rollback")
)
def test_transition_and_history_never_partially_commit(
    database: sessionmaker[Session],
    actors: Actors,
    failure: str,
) -> None:
    [task_id] = seed(database, actors.author, (None,))
    before = snapshot(database, actors.author, task_id)

    class Abort(Exception):
        pass

    if failure != "caller-rollback":
        sql = (
            "ALTER TABLE tasks ADD CHECK (status <> 'done')"
            if failure == "task-update"
            else "ALTER TABLE task_status_history ADD CHECK (false)"
        )
        with database.begin() as session:
            session.execute(text(sql))
    expected_error = Abort if failure == "caller-rollback" else IntegrityError
    with pytest.raises(expected_error), database.begin() as session:
        service = TaskService(session, actors.author)
        task = service.transition(task_id, 1, TaskStatus.DONE)
        assert task.version == 2 and task.status == TaskStatus.DONE
        assert len(service.history(task_id)) == 1
        raise Abort

    assert snapshot(database, actors.author, task_id) == before


def test_orm_version_predicate_rejects_stale_flush(
    database: sessionmaker[Session],
    actors: Actors,
) -> None:
    [task_id] = seed(database, actors.author, (None,))
    with database() as stale:
        cached = stale.get_one(Task, task_id)
        assert cached.version == 1
        with database.begin() as writer:
            TaskService(writer, actors.author).update(
                task_id, 1, TaskPatch(title="Winner")
            )
        cached.description = "Rejected by the version predicate"
        with pytest.raises(StaleDataError):
            stale.flush()
        stale.rollback()
    after, history = snapshot(database, actors.author, task_id)
    assert (after["version"], after["title"], after["description"]) == (
        2,
        "Winner",
        None,
    )
    assert history == []


@pytest.mark.parametrize("different_payload", (False, True))
def test_duplicate_create_waits_and_rechecks_committed_request(
    database: sessionmaker[Session],
    actors: Actors,
    different_payload: bool,
) -> None:
    task_id = uuid4()
    original = TaskCreate(id=task_id, title="Original")
    retry = TaskCreate(id=task_id, title="Changed") if different_payload else original

    def create_retry(session: Session) -> None:
        task = TaskService(session, actors.author).create(retry)
        assert (task.id, task.title, task.version) == (task_id, "Original", 1)

    with ThreadPoolExecutor(max_workers=1) as executor:
        with database.begin() as session:
            TaskService(session, actors.author).create(original)
            worker = wait_for_worker(
                executor, session, database, create_retry, "advisory"
            )
        if different_payload:
            with pytest.raises(TaskConflict):
                worker.result(timeout=10)
        else:
            worker.result(timeout=10)

    assert committed_graph(database) == {task_id: None}
    after, history = snapshot(database, actors.author, task_id)
    assert (after["title"], after["version"], history) == ("Original", 1, [])
