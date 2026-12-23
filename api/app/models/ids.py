from sqlalchemy import Column, Integer, String, Table, event, func, select
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.engine import Connection
from sqlmodel import SQLModel

id_counters = Table(
    "id_counters",
    SQLModel.metadata,
    Column("name", String, primary_key=True),
    Column("last_id", Integer, nullable=False),
)

_counted: list[Table] = []


def _reserve(connection: Connection, table: Table, count: int) -> int:
    highest = select(func.coalesce(func.max(table.c.id), 0)).scalar_subquery()
    statement = insert(id_counters).values(name=table.name, last_id=highest + count)
    statement = statement.on_conflict_do_update(
        index_elements=[id_counters.c.name],
        set_={
            "last_id": func.max(
                id_counters.c.last_id, statement.excluded.last_id - count
            )
            + count
        },
    ).returning(id_counters.c.last_id)
    return connection.execute(statement).scalar_one()


def _assign_id(mapper, connection: Connection, target) -> None:
    if target.id is None:
        target.id = _reserve(connection, mapper.local_table, 1)


def never_reuse_ids(*models: type[SQLModel]) -> None:
    for model in models:
        _counted.append(model.__table__)
        event.listen(model, "before_insert", _assign_id)


def seed_id_counters(connection: Connection) -> None:
    for table in _counted:
        _reserve(connection, table, 0)
