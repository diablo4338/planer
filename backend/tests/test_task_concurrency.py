from concurrent.futures import ThreadPoolExecutor
from queue import Queue
from threading import Barrier
from time import monotonic, sleep
from uuid import UUID, uuid4

import pytest
from sqlalchemy import func, select, text
from sqlalchemy.orm import Session, sessionmaker

from app.models import Task, TaskStatus
from app.task_inputs import TaskCreate, TaskPatch
from app.tasks import InvalidTask, TaskConflict, TaskService
from tests.conftest import Actors

pytestmark = pytest.mark.postgres


def test_concurrent_reparent_sees_preceding_commit(
    database: sessionmaker[Session], actors: Actors
) -> None:
    first_id, second_id = uuid4(), uuid4()
    with database.begin() as session:
        service = TaskService(session, actors.author)
        for task_id in (first_id, second_id):
            service.create(TaskCreate(id=task_id, title="Root"))

    worker_pid: Queue[int] = Queue()

    def move_second() -> None:
        with database.begin() as session:
            pid = session.scalar(select(func.pg_backend_pid()))
            assert isinstance(pid, int)
            worker_pid.put(pid)
            TaskService(session, actors.author).update(
                second_id, 1, TaskPatch(parent_id=first_id)
            )

    with ThreadPoolExecutor(max_workers=1) as executor:
        with database.begin() as session:
            TaskService(session, actors.author).update(
                first_id, 1, TaskPatch(parent_id=second_id)
            )
            worker = executor.submit(move_second)
            pid = worker_pid.get(timeout=5)
            waiting = text(
                "SELECT EXISTS (SELECT 1 FROM pg_locks "
                "WHERE pid = :pid AND locktype = 'advisory' AND NOT granted)"
            )
            deadline = monotonic() + 5
            while not session.scalar(waiting, {"pid": pid}):
                assert monotonic() < deadline, (
                    "Second reparent never waited for the hierarchy lock"
                )
                sleep(0.02)
        with pytest.raises(InvalidTask, match="descendant"):
            worker.result(timeout=5)

    with database.begin() as session:
        service = TaskService(session, actors.author)
        assert service.ancestors(first_id) == [second_id]
        assert service.ancestors(second_id) == []
        assert service.get(second_id).version == 1


def test_simultaneous_create_replays_one_task(
    database: sessionmaker[Session], actors: Actors
) -> None:
    task_id = uuid4()
    start = Barrier(2)

    def create() -> UUID:
        with database.begin() as session:
            start.wait(timeout=5)
            return (
                TaskService(session, actors.author)
                .create(TaskCreate(id=task_id, title="Same request"))
                .id
            )

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = [executor.submit(create) for _ in range(2)]
        assert [future.result(timeout=10) for future in results] == [task_id, task_id]

    with database.begin() as session:
        assert session.scalar(select(func.count()).select_from(Task)) == 1


def test_simultaneous_transitions_accept_one_version(
    database: sessionmaker[Session], actors: Actors
) -> None:
    task_id = uuid4()
    with database.begin() as session:
        TaskService(session, actors.author).create(TaskCreate(id=task_id, title="Task"))

    start = Barrier(2)

    def transition(target: TaskStatus) -> bool:
        try:
            with database.begin() as session:
                start.wait(timeout=5)
                TaskService(session, actors.author).transition(task_id, 1, target)
        except TaskConflict:
            return False
        return True

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = [
            executor.submit(transition, target)
            for target in (TaskStatus.IN_PROGRESS, TaskStatus.DONE)
        ]
        assert sorted(future.result(timeout=10) for future in results) == [False, True]

    with database.begin() as session:
        service = TaskService(session, actors.author)
        task = service.get(task_id)
        assert task.version == 2
        [history] = service.history(task_id)
        assert history.new_status == task.status
