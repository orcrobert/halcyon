from uuid import uuid4

from sqlalchemy import update
from sqlmodel import Session

from api.app.models.tables import Atmosphere, utcnow

RUNNING = ("pending", "generating")
RETRYABLE = ("failed", "cancelled")

ANY_RUN = object()


def new_run_token() -> str:
    return uuid4().hex


def transition(
    session: Session,
    atmosphere_id: int,
    expected: tuple[str, ...],
    held_by: object = ANY_RUN,
    **values: object,
) -> bool:
    statement = update(Atmosphere).where(
        Atmosphere.id == atmosphere_id, Atmosphere.status.in_(expected)
    )
    if held_by is not ANY_RUN:
        statement = statement.where(Atmosphere.run_token == held_by)
    result = session.execute(
        statement.values(updated_at=utcnow(), **values).execution_options(
            synchronize_session=False
        )
    )
    return result.rowcount == 1
