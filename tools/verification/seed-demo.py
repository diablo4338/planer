"""Populate an empty, dedicated Stage 3 demo database."""
import json
import os
from datetime import date, time
from uuid import NAMESPACE_URL, uuid5

from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from app.assignment_service import AdmittedTaskService
from app.auth_models import AllowedAccount
from app.auth_service import add_account, issue_session
from app.database import database_url
from app.google_oidc import GoogleIdentity
from app.models import Task, TaskStatus, User
from app.task_inputs import TaskCreate

assert os.environ["POSTGRES_DB"] == "family_plan_stage3_demo"
assert os.environ["APP_ENV"] == "development"
assert os.environ["PUBLIC_ORIGIN"] == "http://127.0.0.1:8082"
db = sessionmaker(create_engine(database_url(), hide_parameters=True))
members = (
    GoogleIdentity("stage3-maria", "maria@example.test", "Мария"),
    GoogleIdentity("stage3-alex", "alex@example.test", "Алексей"),
)
with db.begin() as s:
    for model in (Task, User, AllowedAccount):
        assert s.scalar(select(model).limit(1)) is None, "Demo database must be empty"
    for identity in members:
        add_account(s, identity.email)
tokens = {
    "main": issue_session(db, members[0], None, 3600),
    "calendar": issue_session(db, members[0], None, 3600),
    "calendar-next": issue_session(db, members[0], None, 3600),
    "calendar-other": issue_session(db, members[1], None, 3600),
    "calendar-retire": issue_session(db, members[0], None, 3600),
    "edit-a": issue_session(db, members[0], None, 3600),
    "edit-a-next": issue_session(db, members[0], None, 3600),
    "edit-logout": issue_session(db, members[0], None, 3600),
    "edit-b": issue_session(db, members[1], None, 3600),
    "logout": issue_session(db, members[0], None, 3600),
    "invalidation": issue_session(db, members[0], None, 3600),
    "expired": issue_session(db, members[0], None, -60),
    "other": issue_session(db, members[1], None, 3600),
    "audit-a": issue_session(db, members[0], None, 3600),
    "audit-b": issue_session(db, members[1], None, 3600),
    "audit-a-next": issue_session(db, members[0], None, 3600),
    "audit-rotation": issue_session(db, members[0], None, 3600),
    "audit-rotation-next": issue_session(db, members[0], None, 3600),
    "audit-rotation-other": issue_session(db, members[1], None, 3600),
    "audit-late": issue_session(db, members[0], None, 3600),
    "audit-late-next": issue_session(db, members[0], None, 3600),
}

# Separate disposable account for the Stage 4 admission test.
revocable = GoogleIdentity("stage4-revoke", "stage4-revoke@example.test", "Тестовый участник")
with db.begin() as s:
    add_account(s, revocable.email)
issue_session(db, revocable, None, 3600)


def key(value):
    return uuid5(NAMESPACE_URL, "family-plan-stage3/" + value)

with db.begin() as s:
    ids = {subject: user_id for subject, user_id in s.execute(select(User.google_sub, User.id))}
    maria, alex = (ids[identity.subject] for identity in members)

def create(name, title, actor, parent=None, assignee=None, status=TaskStatus.OPEN, **fields):
    with db.begin() as s:
        svc = AdmittedTaskService(s, actor)
        svc.create(TaskCreate(id=key(name), parent_id=key(parent) if parent else None,
            title=title, assignee_id=assignee, **fields))
    if status != TaskStatus.OPEN:
        with db.begin() as s:
            AdmittedTaskService(s, assignee or actor).transition(key(name), 1, status)

create("home", "Дом и семья", alex)
create("kita", "Детский сад", alex, parent="home", status=TaskStatus.IN_PROGRESS)
create("call", "Позвонить в Kita", alex, parent="kita", assignee=maria,
       description="Уточнить наличие свободных мест.\nПодготовить вопросы для звонка и записать ответ.",
       event_date=date(2026, 11, 26), event_time=time(14, 30), event_description="Звонок в детский сад")
create("docs", "Подготовить документы", maria, parent="kita", status=TaskStatus.DONE,
       event_date=date(2026, 11, 27))
create("shop", "Покупки", maria, parent="home")
create("shop-child", "Составить список покупок", maria, parent="shop")
create("bike", "Велосипед", maria)
create("parts", "Забрать запчасти", maria, parent="bike", event_date=date(2026, 11, 26), event_time=time(18))
create("personal", "Личные проекты", maria)
create("long", "Согласовать подробный список поставщиков и уточнить сроки доставки для семейного проекта", maria,
       parent="personal", description="Длинное описание\n" + "Подробности проекта. " * 80)
create("depth-a", "Вложенная папка", maria, parent="long")
create("depth-b", "Проверить результаты", maria, parent="depth-a")
create("other", "Проекты Алексея", alex)
if os.environ.get("FAMILY_PLAN_CALENDAR_DEMO") == "1":
    event_day = date(2026, 11, 26)
    create("calendar-root", "Закрытая ветка календаря", alex,
           event_date=event_day, event_time=time(12))
    previous = "calendar-root"
    for index in range(1, 7):
        child = f"calendar-depth-{index}"
        create(child, f"Раздел календаря {index}", alex, parent=previous)
        previous = child
    create("calendar-deep", "Глубокое событие", maria, parent=previous,
           event_date=event_day, event_time=time(10), event_description="Уточнить детали",
           status=TaskStatus.IN_PROGRESS)
    create("calendar-done", "Завершённое событие", maria,
           event_date=event_day, status=TaskStatus.DONE)
    create("calendar-tie", "Альтернативная встреча", maria, event_date=event_day, event_time=time(10))
    create("calendar-december", "Задача в декабре", maria, event_date=date(2026, 12, 31))
if os.environ.get("FAMILY_PLAN_OWNERSHIP_DEMO") == "1":
    long_name = GoogleIdentity(
        "stage51-long", "stage51-long@example.test",
        "Александра Константиновна Волкова-Миронова",
    )
    with db.begin() as s:
        add_account(s, long_name.email)
    issue_session(db, long_name, None, 3600)
    with db.begin() as s:
        long_id = s.scalar(select(User.id).where(User.google_sub == long_name.subject))
    create("owner-project", "План семейной поездки", maria, assignee=long_id,
           event_date=date(2027, 6, 16), event_time=time(9))
    create("owner-self", "Заказать билеты", alex, parent="owner-project", assignee=maria,
           event_date=date(2027, 6, 15), status=TaskStatus.DONE)
    create("owner-mine", "Проверить документы", maria, parent="owner-project",
           event_date=date(2027, 6, 17), event_time=time(10), status=TaskStatus.IN_PROGRESS)
    create("owner-unassigned", "Уточнить расписание музея", alex, parent="owner-project",
           event_date=date(2027, 6, 16))
    create("owner-mix", "Составить подробный список вещей для поездки всей семьи", maria,
           parent="owner-project", event_date=date(2027, 6, 17))
    create("owner-mix-other", "Подтвердить бронь гостиницы", maria,
           parent="owner-project", assignee=alex, event_date=date(2027, 6, 17))
print(json.dumps(tokens))
