import pytest

from api.tests.conftest import RecordingWorker


@pytest.fixture
def other(client, register):
    return {"Authorization": f"Bearer {register(email='other@halcyon.test')}"}


def _create(client, auth, prompt="a rainy library") -> int:
    return client.post("/api/atmospheres", headers=auth, json={"prompt": prompt}).json()[
        "data"
    ]["id"]


def _list(client, auth, **params) -> dict:
    response = client.get("/api/atmospheres", headers=auth, params=params)
    assert response.status_code == 200, response.text
    return response.json()


def _patch(client, auth, atmosphere_id, **body):
    return client.patch(f"/api/atmospheres/{atmosphere_id}", headers=auth, json=body)


def _set_status(atmosphere_id: int, status: str) -> None:
    from api.app.db import session_scope
    from api.app.models.tables import Atmosphere

    with session_scope() as session:
        atmosphere = session.get(Atmosphere, atmosphere_id)
        atmosphere.status = status
        session.add(atmosphere)
        session.commit()


def test_cursor_paging_has_no_gaps_or_repeats_across_changes(client, auth):
    ids = [_create(client, auth, f"scene {n}") for n in range(45)]

    first = _list(client, auth)
    seen = [row["id"] for row in first["data"]]

    client.delete(f"/api/atmospheres/{seen[3]}", headers=auth)
    client.delete(f"/api/atmospheres/{seen[-1]}", headers=auth)
    _create(client, auth, "made between pages")

    cursor = first["meta"]["next_cursor"]
    while cursor:
        body = _list(client, auth, cursor=cursor)
        seen += [row["id"] for row in body["data"]]
        cursor = body["meta"]["next_cursor"]

    assert seen == ids[::-1]
    assert body["meta"]["total"] == 44


def test_cursor_paging_breaks_ties_on_the_id(client, auth):
    from datetime import datetime, timezone

    from api.app.db import session_scope
    from api.app.models.tables import Atmosphere

    ids = [_create(client, auth, f"scene {n}") for n in range(25)]
    with session_scope() as session:
        for atmosphere_id in ids:
            atmosphere = session.get(Atmosphere, atmosphere_id)
            atmosphere.created_at = datetime(2026, 1, 1, tzinfo=timezone.utc)
            session.add(atmosphere)
        session.commit()

    first = _list(client, auth)
    second = _list(client, auth, cursor=first["meta"]["next_cursor"])

    assert [row["id"] for row in first["data"] + second["data"]] == ids[::-1]
    assert second["meta"]["next_cursor"] is None


def test_a_full_last_page_has_no_cursor(client, auth):
    for n in range(20):
        _create(client, auth, f"scene {n}")

    assert _list(client, auth)["meta"]["next_cursor"] is None


def test_page_numbers_still_work(client, auth):
    for n in range(21):
        _create(client, auth, f"scene {n}")

    body = _list(client, auth, page=2)

    assert [row["prompt"] for row in body["data"]] == ["scene 0"]
    assert body["meta"]["current_page"] == 2
    assert body["meta"]["last_page"] == 2


def test_a_malformed_cursor_is_rejected(client, auth):
    response = client.get("/api/atmospheres?cursor=nonsense", headers=auth)

    assert response.status_code == 422


def test_search_covers_titles_and_prompts_on_every_page(client, auth):
    old = _create(client, auth, "a Lighthouse in fog")
    titled = _create(client, auth, "waves")
    _set_status(titled, "ready")
    _patch(client, auth, titled, title="ȘOAPTE de seară")
    for n in range(22):
        _create(client, auth, f"scene {n}")

    assert [r["id"] for r in _list(client, auth, q="  lighthouse ")["data"]] == [old]
    assert [r["id"] for r in _list(client, auth, q="șoapte")["data"]] == [titled]
    assert _list(client, auth, q="scene")["meta"]["total"] == 22


def test_search_treats_wildcards_literally(client, auth):
    percent = _create(client, auth, "100% rain")
    underscore = _create(client, auth, "snake_case forest")
    backslash = _create(client, auth, "back\\slash cave")
    _create(client, auth, "plain meadow")

    for needle, match in (("%", percent), ("_", underscore), ("\\", backslash)):
        assert [r["id"] for r in _list(client, auth, q=needle)["data"]] == [match]


def test_search_and_favourites_never_cross_accounts(client, auth, other):
    theirs = _create(client, other, "shared words")
    _patch(client, other, theirs, favourite=True)

    assert _list(client, auth, q="shared")["data"] == []
    assert _list(client, auth, favourite=True)["meta"]["total"] == 0


def test_favourites_filter_and_keep_date_order(client, auth):
    first = _create(client, auth, "one")
    second = _create(client, auth, "two")
    third = _create(client, auth, "three")

    assert _patch(client, auth, first, favourite=True).json()["data"]["favourite"]
    _patch(client, auth, third, favourite=True)

    assert [r["id"] for r in _list(client, auth)["data"]] == [third, second, first]
    assert [r["id"] for r in _list(client, auth, favourite=True)["data"]] == [
        third,
        first,
    ]

    _patch(client, auth, first, favourite=False)
    assert [r["id"] for r in _list(client, auth, favourite=True)["data"]] == [third]


def test_rename_trims_and_leaves_order_and_favourite_alone(client, auth):
    first = _create(client, auth, "one")
    second = _create(client, auth, "two")
    _set_status(first, "ready")
    _patch(client, auth, first, favourite=True)

    body = _patch(client, auth, first, title="  Quiet harbour  ").json()["data"]

    assert body["title"] == "Quiet harbour"
    assert body["favourite"] is True
    assert [r["id"] for r in _list(client, auth)["data"]] == [second, first]


@pytest.mark.parametrize("title", ["", "   ", "x" * 121])
def test_rename_rejects_bad_titles(client, auth, title):
    atmosphere_id = _create(client, auth)
    _set_status(atmosphere_id, "ready")

    assert _patch(client, auth, atmosphere_id, title=title).status_code == 422


@pytest.mark.parametrize("status", ["pending", "generating"])
def test_rename_waits_for_generation_but_favourite_does_not(client, auth, status):
    atmosphere_id = _create(client, auth)
    _set_status(atmosphere_id, status)

    assert _patch(client, auth, atmosphere_id, title="Early").status_code == 409
    assert _patch(client, auth, atmosphere_id, favourite=True).status_code == 200


def test_you_cannot_update_another_users_atmosphere(client, auth, other):
    atmosphere_id = _create(client, auth)
    _set_status(atmosphere_id, "ready")

    assert _patch(client, other, atmosphere_id, title="Mine now").status_code == 404
    assert _patch(client, other, atmosphere_id, favourite=True).status_code == 404


def test_a_rename_survives_regenerating_the_scene(client, auth, ready_atmosphere):
    from api.app.main import app
    from api.app.services.pipeline import run_generation

    app.state.worker = RecordingWorker()
    _patch(client, auth, ready_atmosphere, title="Kept name")

    fresh = client.post(
        f"/api/atmospheres/{ready_atmosphere}/regenerate", headers=auth
    ).json()["data"]["id"]
    run_generation(fresh)

    for atmosphere_id in (ready_atmosphere, fresh):
        body = client.get(f"/api/atmospheres/{atmosphere_id}", headers=auth).json()
        assert body["data"]["title"] == "Kept name"


def test_init_db_adds_the_favourite_column_to_existing_atmospheres(client, auth):
    from sqlalchemy import text

    from api.app.db import get_engine, init_db

    atmosphere_id = _create(client, auth)
    with get_engine().begin() as connection:
        connection.execute(text("ALTER TABLE atmospheres DROP COLUMN favourite"))

    init_db()

    row = _list(client, auth)["data"][0]
    assert row["id"] == atmosphere_id
    assert row["favourite"] is False
    assert _patch(client, auth, atmosphere_id, favourite=True).status_code == 200
