import base64
import logging
import threading

import pytest
from sqlalchemy import text
from sqlmodel import select

from api.app.db import get_engine, init_db, session_scope
from api.app.models.tables import Atmosphere, GeneratorProfile, User
from api.app.services import pipeline, storage
from api.app.services.pipeline import regenerate_element, run_generation
from api.app.worker import GenerationWorker
from api.tests.conftest import wav_bytes


def bearer(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


def create(client, headers, prompt: str, **extra) -> int:
    response = client.post(
        "/api/atmospheres", headers=headers, json={"prompt": prompt, **extra}
    )
    assert response.status_code == 202, response.text
    return response.json()["data"]["id"]


def show(client, headers, atmosphere_id: int) -> dict:
    return client.get(f"/api/atmospheres/{atmosphere_id}", headers=headers).json()[
        "data"
    ]


def delete(client, headers, path: str) -> None:
    assert client.delete(path, headers=headers).status_code == 204


def files(atmosphere_id: int) -> list[str]:
    directory = storage.atmosphere_dir(atmosphere_id)
    return sorted(p.name for p in directory.glob("*")) if directory.exists() else []


def during_generation(monkeypatch, action) -> None:
    import api.app.services.generator as generator_module

    answer = generator_module.requests.post
    done = []

    def post(url, **kwargs):
        response = answer(url, **kwargs)
        if not done:
            done.append(True)
            action()
        return response

    monkeypatch.setattr(generator_module.requests, "post", post)


def during_mix(monkeypatch, action) -> None:
    mix = pipeline.analyze

    def analyze(elements):
        result = mix(elements)
        action()
        return result

    monkeypatch.setattr(pipeline, "analyze", analyze)


def style_reference() -> dict:
    return {
        "name": "clip",
        "start_s": 0,
        "end_s": 2,
        "audio_b64": base64.b64encode(wav_bytes()).decode(),
    }


@pytest.fixture
def other(register):
    return bearer(register(email="other@halcyon.test"))


def assert_untouched(client, headers, atmosphere_id: int, prompt: str) -> None:
    body = show(client, headers, atmosphere_id)
    assert body["prompt"] == prompt
    assert body["title"] is None
    assert body["status"] == "pending"
    assert body["error"] is None
    assert body["elements"] == []
    assert files(atmosphere_id) == []


def test_deleting_mid_generation_leaves_the_next_scene_alone(
    client, auth, other, stub_pipeline, monkeypatch, caplog
):
    first = create(client, auth, "first scene", style=style_reference())
    second = []

    def replace():
        delete(client, auth, f"/api/atmospheres/{first}")
        second.append(create(client, other, "second scene"))

    during_generation(monkeypatch, replace)

    with caplog.at_level(logging.INFO):
        run_generation(first)

    assert second[0] != first
    assert_untouched(client, other, second[0], "second scene")
    assert files(first) == []
    assert not storage.style_path(first).exists()
    assert not [r for r in caplog.records if r.levelno >= logging.ERROR]


def test_deleting_during_the_mix_stops_quietly(
    client, auth, stub_pipeline, monkeypatch, caplog
):
    first = create(client, auth, "first scene")
    during_mix(monkeypatch, lambda: delete(client, auth, f"/api/atmospheres/{first}"))

    with caplog.at_level(logging.INFO):
        run_generation(first)

    assert files(first) == []
    assert not [r for r in caplog.records if r.levelno >= logging.ERROR]


def test_deleting_a_queued_scene_does_not_hand_its_job_on(
    client, auth, other, stub_pipeline
):
    first = create(client, auth, "first scene")
    delete(client, auth, f"/api/atmospheres/{first}")
    second = create(client, other, "second scene")

    run_generation(first)

    assert second != first
    assert_untouched(client, other, second, "second scene")


def test_the_worker_moves_on_to_the_next_job_after_a_deletion(
    client, auth, other, stub_pipeline, monkeypatch
):
    first = create(client, auth, "first scene")
    second = []

    def replace():
        delete(client, auth, f"/api/atmospheres/{first}")
        second.append(create(client, other, "second scene"))
        worker.submit(second[0])

    during_generation(monkeypatch, replace)
    worker = GenerationWorker(run_generation)
    worker.start()
    worker.submit(first)
    finished = threading.Thread(target=worker._queue.join, daemon=True)
    finished.start()
    finished.join(timeout=30)
    worker.stop()

    body = show(client, other, second[0])
    assert body["status"] == "ready"
    assert body["prompt"] == "second scene"
    assert files(first) == []


@pytest.fixture
def layers(client, auth, ready_atmosphere):
    return show(client, auth, ready_atmosphere)["elements"]


@pytest.fixture
def refiner(monkeypatch):
    reply = (
        '{"elements": [{"label": "Softer rain", "type": "sound",'
        ' "prompt": "gentle rain"}]}'
    )
    monkeypatch.setattr(
        "api.app.services.decomposer.complete_json", lambda *_: reply
    )


@pytest.mark.parametrize("feedback", [None, "too harsh"])
def test_deleting_a_layer_during_its_regeneration_leaves_no_files(
    client, auth, ready_atmosphere, layers, refiner, monkeypatch, caplog, feedback
):
    target, kept = layers
    before = files(ready_atmosphere)
    during_generation(
        monkeypatch, lambda: delete(client, auth, f"/api/elements/{target['id']}")
    )

    with caplog.at_level(logging.INFO):
        regenerate_element(target["id"], feedback)

    body = show(client, auth, ready_atmosphere)
    assert [e["id"] for e in body["elements"]] == [kept["id"]]
    assert body["elements"][0]["status"] == "ready"
    assert files(ready_atmosphere) == [f for f in before if f.startswith("01_")]
    assert not [r for r in caplog.records if r.levelno >= logging.ERROR]


def test_deleting_a_layer_while_its_new_audio_is_written_leaves_no_files(
    client, auth, ready_atmosphere, layers, refiner, monkeypatch
):
    target, _ = layers
    before = files(ready_atmosphere)
    write = storage.write_element_audio
    deleted = []

    def delete_then_write(*args, **kwargs):
        if not deleted:
            deleted.append(True)
            delete(client, auth, f"/api/elements/{target['id']}")
        return write(*args, **kwargs)

    monkeypatch.setattr(storage, "write_element_audio", delete_then_write)
    regenerate_element(target["id"], "too harsh")

    assert deleted
    assert files(ready_atmosphere) == [f for f in before if f.startswith("01_")]


@pytest.mark.parametrize("moment", [during_generation, during_mix])
def test_deleting_a_sibling_during_regeneration_still_finishes_the_layer(
    client, auth, ready_atmosphere, layers, refiner, monkeypatch, moment
):
    target, sibling = layers
    moment(monkeypatch, lambda: delete(client, auth, f"/api/elements/{sibling['id']}"))

    regenerate_element(target["id"], "too harsh")

    body = show(client, auth, ready_atmosphere)
    assert [e["id"] for e in body["elements"]] == [target["id"]]
    assert body["elements"][0]["status"] == "ready"
    assert body["elements"][0]["version"] == 2
    assert all(f.startswith("00_") for f in files(ready_atmosphere))


def test_deleting_the_scene_during_regeneration_leaves_the_next_scene_alone(
    client, auth, other, ready_atmosphere, layers, monkeypatch
):
    second = []

    def replace():
        delete(client, auth, f"/api/atmospheres/{ready_atmosphere}")
        second.append(create(client, other, "second scene"))

    during_generation(monkeypatch, replace)
    regenerate_element(layers[-1]["id"], None)

    assert second[0] != ready_atmosphere
    assert_untouched(client, other, second[0], "second scene")
    assert files(ready_atmosphere) == []


def test_a_deleted_layer_id_is_not_handed_out_again(
    client, auth, other, ready_atmosphere, layers
):
    delete(client, auth, f"/api/atmospheres/{ready_atmosphere}")
    second = create(client, other, "second scene")
    run_generation(second)

    ids = [e["id"] for e in show(client, other, second)["elements"]]
    assert min(ids) > max(e["id"] for e in layers)


def add_user(session, email: str) -> int:
    user = User(name="x", email=email, password_hash="x")
    session.add(user)
    session.commit()
    return user.id


def add_atmosphere(session, user_id: int) -> int:
    atmosphere = Atmosphere(user_id=user_id, prompt="p")
    session.add(atmosphere)
    session.commit()
    return atmosphere.id


def test_an_upgraded_database_keeps_a_deleted_newest_id_retired(client):
    with session_scope() as session:
        user_id = add_user(session, "a@halcyon.test")
        newest = [add_atmosphere(session, user_id) for _ in range(3)][-1]
    with get_engine().begin() as connection:
        connection.execute(text("DROP TABLE IF EXISTS id_counters"))

    init_db()

    with session_scope() as session:
        session.delete(session.get(Atmosphere, newest))
        session.commit()
        assert add_atmosphere(session, user_id) == newest + 1


@pytest.mark.parametrize("model", ["user", "generator"])
def test_deleted_newest_ids_are_not_reused(client, model):
    with session_scope() as session:
        owner = add_user(session, "a@halcyon.test")

        def make(number: int):
            if model == "user":
                return User(name="x", email=f"{number}@x.test", password_hash="x")
            return GeneratorProfile(user_id=owner, name=str(number), url="http://x")

        first = make(1)
        session.add(first)
        session.commit()
        gone = first.id
        session.delete(first)
        session.commit()
        second = make(2)
        session.add(second)
        session.commit()

        assert second.id > gone


def test_several_rows_in_one_flush_get_distinct_ids(client):
    with session_scope() as session:
        user_id = add_user(session, "a@halcyon.test")
        rows = [Atmosphere(user_id=user_id, prompt=str(n)) for n in range(25)]
        session.add_all(rows)
        session.commit()
        ids = [row.id for row in rows]

    assert ids == list(range(ids[0], ids[0] + 25))


def test_a_rolled_back_insert_does_not_break_allocation(client):
    with session_scope() as session:
        user_id = add_user(session, "a@halcyon.test")
        first = add_atmosphere(session, user_id)
        session.add(Atmosphere(user_id=user_id, prompt="p"))
        session.flush()
        session.rollback()

        assert add_atmosphere(session, user_id) == first + 1


def test_concurrent_inserts_get_distinct_ids(client):
    with session_scope() as session:
        user_id = add_user(session, "a@halcyon.test")
    ids: list[int] = []
    errors: list[Exception] = []

    def insert():
        try:
            for _ in range(20):
                with session_scope() as session:
                    session.exec(select(Atmosphere.id)).all()
                    ids.append(add_atmosphere(session, user_id))
        except Exception as exc:
            errors.append(exc)

    threads = [threading.Thread(target=insert) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert errors == []
    assert len(set(ids)) == 160


def test_a_deploy_for_a_deleted_generator_leaves_the_next_one_alone(
    client, auth, other, tmp_path, monkeypatch, caplog
):
    from api.app.config import settings
    from api.app.services import modal_deploy

    root = tmp_path / "generators"
    (root / "modal").mkdir(parents=True)
    (root / "modal" / "deploy.py").write_text("")
    monkeypatch.setattr(settings, "generators_dir", str(root))
    monkeypatch.setattr(settings, "modal_token_id", "ak")
    monkeypatch.setattr(settings, "modal_token_secret", "as")

    def add_generator(headers, url):
        listing = client.post(
            "/api/generators",
            headers=headers,
            json={"name": "Modal", "url": url, "kind": "modal"},
        ).json()["data"]
        return listing["generators"][0]["id"]

    first = add_generator(auth, "https://a--one.modal.run")
    second = []

    def lines():
        client.delete(f"/api/generators/{first}", headers=auth)
        second.append(add_generator(other, "https://b--two.modal.run"))
        yield "https://a--deployed.modal.run\n"

    class Process:
        stdout = lines()

        def wait(self):
            return 0

        def kill(self):
            return None

    monkeypatch.setattr(modal_deploy.subprocess, "Popen", lambda *a, **k: Process())

    modal_deploy.run_deploy(first)

    with session_scope() as session:
        profile = session.get(GeneratorProfile, second[0])
        assert second[0] != first
        assert profile.url == "https://b--two.modal.run"
        assert profile.deploy_status is None
        assert profile.deploy_log is None
