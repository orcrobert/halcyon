from datetime import datetime

from sqlmodel import Session, and_, func, or_, select

from api.app.models.tables import Atmosphere


def encode_cursor(atmosphere: Atmosphere) -> str:
    return f"{atmosphere.created_at.isoformat()}~{atmosphere.id}"


def decode_cursor(cursor: str) -> tuple[datetime, int]:
    created_at, _, atmosphere_id = cursor.partition("~")
    return datetime.fromisoformat(created_at), int(atmosphere_id)


def _filters(user_id: int, q: str, favourite: bool) -> list:
    filters = [Atmosphere.user_id == user_id]
    needle = q.strip().casefold()
    if needle:
        filters.append(
            or_(
                func.casefold(Atmosphere.title).contains(needle, autoescape=True),
                func.casefold(Atmosphere.prompt).contains(needle, autoescape=True),
            )
        )
    if favourite:
        filters.append(Atmosphere.favourite.is_(True))
    return filters


def list_page(
    session: Session,
    user_id: int,
    *,
    q: str,
    favourite: bool,
    after: tuple[datetime, int] | None,
    offset: int,
    limit: int,
) -> tuple[list[Atmosphere], int, str | None]:
    filters = _filters(user_id, q, favourite)
    total = session.exec(select(func.count(Atmosphere.id)).where(*filters)).one()

    statement = select(Atmosphere).where(*filters)
    if after is None:
        statement = statement.offset(offset)
    else:
        created_at, atmosphere_id = after
        statement = statement.where(
            or_(
                Atmosphere.created_at < created_at,
                and_(
                    Atmosphere.created_at == created_at,
                    Atmosphere.id < atmosphere_id,
                ),
            )
        )
    rows = session.exec(
        statement.order_by(
            Atmosphere.created_at.desc(), Atmosphere.id.desc()
        ).limit(limit + 1)
    ).all()

    next_cursor = encode_cursor(rows[limit - 1]) if len(rows) > limit else None
    return list(rows[:limit]), total, next_cursor
