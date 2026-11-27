"""Measure admission wait in the disposable Stage 6.2 PostgreSQL stack."""

from concurrent.futures import ThreadPoolExecutor
from threading import Event
from time import perf_counter, sleep

from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session

from app.auth_service import lock_admission
from app.database import database_url

engine = create_engine(database_url(), hide_parameters=True)


def acquire(exclusive: bool, ready: Event) -> float:
    with Session(engine) as session, session.begin():
        session.execute(text("SET LOCAL statement_timeout = '5s'"))
        start = perf_counter()
        ready.set()
        lock_admission(session, exclusive=exclusive)
        return (perf_counter() - start) * 1000


try:
    with ThreadPoolExecutor(max_workers=1) as pool:
        for exclusive in (False, True):
            with Session(engine) as holder, holder.begin():
                holder.execute(text("SET LOCAL statement_timeout = '5s'"))
                lock_admission(holder)
                ready = Event()
                waiter = pool.submit(acquire, exclusive, ready)
                assert ready.wait(timeout=5)
                sleep(0.2)
                completed_while_shared = waiter.done()
                assert completed_while_shared is (not exclusive)
            elapsed = waiter.result(timeout=5)
            print(
                f"exclusive={exclusive} completed_while_shared={completed_while_shared} "
                f"acquisition_ms={elapsed:.2f}"
            )
finally:
    engine.dispose()
