import json
from concurrent.futures import ThreadPoolExecutor

import pytest

from api.app.config import MAX_REVIEW_LAYERS
from api.app.services import storage

ADDED = {
    "elements": [
        {
            "label": "Distant owl",
            "type": "sound",
            "role": "event",
            "frequency": "rare",
            "prompt": "single owl hoot, distant, soft",
            "volume": 2.0,
            "pan": 1.0,
        }
    ]
}


@pytest.fixture
def scene(client, auth, ready_atmosphere):
    def _scene() -> list[dict]:
        return client.get(f"/api/atmospheres/{ready_atmosphere}", headers=auth).json()[
            "data"
        ]["elements"]

    return _scene


@pytest.fixture
def llm(monkeypatch):
    seen: list[str] = []
    reply = {"body": ADDED}

    def complete(_config, _system, user_prompt):
        seen.append(user_prompt)
        return json.dumps(reply["body"])

    monkeypatch.setattr("api.app.services.decomposer.complete_json", complete)
    return seen, reply


def add(client, auth, atmosphere_id, description="an owl far away"):
    return client.post(
        f"/api/atmospheres/{atmosphere_id}/elements",
        headers=auth,
        json={"description": description},
    )


def duplicate(client, auth, element_id):
    return client.post(f"/api/elements/{element_id}/duplicate", headers=auth)


def row(element_id: int):
    from api.app.db import session_scope
    from api.app.models.tables import Element

    with session_scope() as session:
        return session.get(Element, element_id)


def work(element_id: int, feedback: str | None = None) -> None:
    from api.app.services.pipeline import regenerate_element

    regenerate_element(element_id, feedback)


def explode(*_args, **_kwargs):
    raise ValueError("the generator is offline")


def test_adding_a_layer_returns_a_busy_row_and_queues_it(
    client, auth, ready_atmosphere, scene
):
    response = add(client, auth, ready_atmosphere)

    assert response.status_code == 202
    created = response.json()["data"]
    assert created["status"] == "regenerating"
    assert created["audio_url"] is None
    assert created["label"] == "An owl far away"
    assert client.app.state.worker.elements == [(created["id"], None)]
    assert [e["id"] for e in scene()][-1] == created["id"]


def test_the_worker_composes_generates_and_mixes_the_layer(
    client, auth, ready_atmosphere, scene, llm
):
    seen, _ = llm
    created = add(client, auth, ready_atmosphere).json()["data"]

    work(created["id"])
    layer = scene()[-1]

    assert layer["status"] == "ready"
    assert layer["label"] == "Distant owl"
    assert layer["playback"] == "oneshot"
    assert layer["interval_min_s"] == 30.0
    assert layer["volume"] != 2.0
    assert layer["pan"] != 1.0
    assert client.get(layer["audio_url"], headers=auth).status_code == 200
    request = json.loads(seen[0])
    assert request["request"] == "an owl far away"
    assert request["scene"] == "a rainy library at dusk"
    assert request["other_layers"] == [e["label"] for e in scene()[:-1]]


def test_the_added_layer_keeps_its_role_for_later(
    client, auth, ready_atmosphere, llm, monkeypatch
):
    from api.app.services import pipeline

    created = add(client, auth, ready_atmosphere).json()["data"]
    work(created["id"])

    seen: list[dict] = []
    real = pipeline.analyze

    def spy(payloads):
        seen.extend(dict(p) for p in payloads)
        return real(payloads)

    monkeypatch.setattr(pipeline, "analyze", spy)
    work(created["id"])
    assert {p["label"]: p["role"] for p in seen}["Distant owl"] == "event"

    fresh = client.post(
        f"/api/atmospheres/{ready_atmosphere}/regenerate", headers=auth
    ).json()["data"]
    pipeline.run_generation(fresh["id"])
    body = client.get(f"/api/atmospheres/{fresh['id']}", headers=auth).json()["data"]
    assert body["elements"][-1]["playback"] == "oneshot"


def test_mix_edits_made_while_generating_survive(
    client, auth, ready_atmosphere, scene, llm, monkeypatch
):
    from api.app.services import pipeline

    first = scene()[0]
    created = add(client, auth, ready_atmosphere).json()["data"]
    real_generate = pipeline.generate
    real_analyze = pipeline.analyze

    def edit_during_generate(*args, **kwargs):
        client.patch(f"/api/elements/{first['id']}", headers=auth, json={"volume": 1.4})
        return real_generate(*args, **kwargs)

    def edit_during_mix(payloads):
        client.patch(f"/api/elements/{first['id']}", headers=auth, json={"pan": -0.9})
        return real_analyze(payloads)

    monkeypatch.setattr(pipeline, "generate", edit_during_generate)
    monkeypatch.setattr(pipeline, "analyze", edit_during_mix)
    work(created["id"])

    after = row(first["id"])
    assert after.volume == 1.4
    assert after.pan == -0.9


def test_a_failed_add_leaves_the_scene_usable_and_can_be_retried(
    client, auth, ready_atmosphere, scene, llm, monkeypatch
):
    from api.app.services import pipeline

    before = scene()
    created = add(client, auth, ready_atmosphere).json()["data"]
    real_generate = pipeline.generate
    monkeypatch.setattr(pipeline, "generate", explode)
    work(created["id"])

    layer = scene()[-1]
    assert layer["status"] == "failed"
    assert layer["audio_url"] is None
    assert layer["label"] == "Distant owl"
    assert "offline" in layer["error"]
    assert scene()[:-1] == before
    audio = client.get(f"/api/elements/{layer['id']}/audio", headers=auth)
    assert audio.status_code == 404
    assert client.post(
        f"/api/atmospheres/{ready_atmosphere}/quality/dismiss", headers=auth
    ).status_code == 200
    assert duplicate(client, auth, layer["id"]).status_code == 409

    fresh = client.post(
        f"/api/atmospheres/{ready_atmosphere}/regenerate", headers=auth
    ).json()["data"]
    assert [e["label"] for e in row_specs(fresh["id"])] == [e["label"] for e in before]

    monkeypatch.setattr(pipeline, "generate", real_generate)
    retried = client.post(
        f"/api/elements/{layer['id']}/regenerate", headers=auth, json={}
    )
    assert retried.status_code == 202
    work(layer["id"])
    assert scene()[-1]["status"] == "ready"
    assert len(llm[0]) == 1


def row_specs(atmosphere_id: int) -> list[dict]:
    from api.app.db import session_scope
    from api.app.models.tables import Atmosphere

    with session_scope() as session:
        return session.get(Atmosphere, atmosphere_id).decomposed_json["elements"]


def test_a_layer_the_model_never_described_is_described_on_retry(
    client, auth, ready_atmosphere, scene, llm, monkeypatch
):
    created = add(client, auth, ready_atmosphere).json()["data"]
    monkeypatch.setattr("api.app.services.decomposer.complete_json", explode)
    work(created["id"])
    assert scene()[-1]["status"] == "failed"

    seen: list[str] = []

    def complete(_config, _system, user_prompt):
        seen.append(user_prompt)
        return json.dumps(ADDED)

    monkeypatch.setattr("api.app.services.decomposer.complete_json", complete)
    work(created["id"], "softer")

    assert json.loads(seen[0])["request"] == "an owl far away. softer"
    assert scene()[-1]["label"] == "Distant owl"
    assert scene()[-1]["status"] == "ready"


def test_a_restart_mid_add_leaves_the_layer_recoverable(
    client, auth, ready_atmosphere, scene, llm
):
    from api.app.worker import reclaim_interrupted

    created = add(client, auth, ready_atmosphere).json()["data"]

    assert reclaim_interrupted() == 1
    assert scene()[-1]["status"] == "failed"

    work(created["id"])
    assert scene()[-1]["status"] == "ready"


def test_a_failed_layer_can_be_deleted_but_never_the_last_audible_one(
    client, auth, ready_atmosphere, scene
):
    first, second = scene()
    created = add(client, auth, ready_atmosphere).json()["data"]

    delete = lambda i: client.delete(f"/api/elements/{i}", headers=auth).status_code

    assert delete(first["id"]) == 204
    assert delete(second["id"]) == 409
    assert delete(created["id"]) == 204
    assert client.get(second["audio_url"], headers=auth).status_code == 200


@pytest.mark.parametrize("target", ["layer", "scene"])
def test_deleting_mid_add_leaves_nothing_behind(
    client, auth, ready_atmosphere, llm, monkeypatch, target
):
    from api.app.services import pipeline

    created = add(client, auth, ready_atmosphere).json()["data"]
    real = pipeline.generate

    def delete_then_generate(*args, **kwargs):
        url = (
            f"/api/elements/{created['id']}"
            if target == "layer"
            else f"/api/atmospheres/{ready_atmosphere}"
        )
        assert client.delete(url, headers=auth).status_code == 204
        return real(*args, **kwargs)

    monkeypatch.setattr(pipeline, "generate", delete_then_generate)
    work(created["id"])

    assert row(created["id"]) is None
    directory = storage.atmosphere_dir(ready_atmosphere)
    if target == "scene":
        assert not directory.exists()
    else:
        assert not list(directory.glob(f"{created['id']:02d}_*"))
        assert len(list(directory.iterdir())) >= 2


def test_duplicating_copies_the_audio_mix_and_takes(
    client, auth, ready_atmosphere, scene
):
    source = scene()[1]
    client.patch(
        f"/api/elements/{source['id']}",
        headers=auth,
        json={"volume": 1.2, "muted": True, "tuning_hz": 432},
    )
    source = scene()[1]

    response = duplicate(client, auth, source["id"])

    assert response.status_code == 201
    copy = response.json()["data"]
    assert copy["label"] == f"{source['label']} 2"
    for key in (
        "volume",
        "pan",
        "depth",
        "eq_json",
        "original",
        "muted",
        "tuning_hz",
        "duration_s",
        "prompt",
        "quality",
    ):
        assert copy[key] == source[key], key
    assert copy["loop_phase"] == 0.5
    assert len(copy["takes"]) == len(source["takes"]) > 0
    assert client.app.state.worker.elements == []

    original, copied = row(source["id"]), row(copy["id"])
    assert original.audio_path != copied.audio_path
    original_files = [original.audio_path, *(t["path"] for t in original.takes_json)]
    copied_files = [copied.audio_path, *(t["path"] for t in copied.takes_json)]
    assert not set(original_files) & set(copied_files)
    for a, b in zip(original_files, copied_files):
        assert (
            storage.resolve_audio(a).read_bytes()
            == storage.resolve_audio(b).read_bytes()
        )

    client.delete(f"/api/elements/{source['id']}", headers=auth)
    assert all(storage.resolve_audio(path).is_file() for path in copied_files)


def test_regenerating_a_copy_leaves_the_source_intact(
    client, auth, ready_atmosphere, scene
):
    source = scene()[1]
    copy = duplicate(client, auth, source["id"]).json()["data"]
    before = storage.resolve_audio(row(source["id"]).audio_path).read_bytes()

    work(copy["id"])

    assert storage.resolve_audio(row(source["id"]).audio_path).read_bytes() == before
    assert row(copy["id"]).status == "ready"


def test_copies_get_distinct_names_and_phases(client, auth, ready_atmosphere, scene):
    source = scene()[0]
    second = duplicate(client, auth, source["id"]).json()["data"]
    third = duplicate(client, auth, second["id"]).json()["data"]

    assert [second["label"], third["label"]] == ["Rain on glass 2", "Rain on glass 3"]
    assert {second["loop_phase"], third["loop_phase"]} == {0.5, 0.25}
    roles = {e["label"]: e["role"] for e in row_specs(ready_atmosphere)}
    assert roles["Rain on glass 3"] == "bed"


def test_names_stay_unique_whatever_the_case(
    client, auth, ready_atmosphere, scene, llm
):
    _, reply = llm
    reply["body"] = {
        "elements": [{"label": "RAIN ON GLASS", "type": "sound", "prompt": "rain"}]
    }
    created = add(client, auth, ready_atmosphere).json()["data"]
    work(created["id"])

    assert scene()[-1]["label"] == "RAIN ON GLASS 2"


def test_positions_never_collide_after_deletions(
    client, auth, ready_atmosphere, scene
):
    first = duplicate(client, auth, scene()[0]["id"]).json()["data"]
    client.delete(f"/api/elements/{first['id']}", headers=auth)
    second = duplicate(client, auth, scene()[0]["id"]).json()["data"]

    assert second["position"] > first["position"]


def test_the_layer_limit_holds_under_racing_requests(
    client, auth, ready_atmosphere, scene
):
    for _ in range(MAX_REVIEW_LAYERS - 3):
        assert add(client, auth, ready_atmosphere).status_code == 202

    with ThreadPoolExecutor(max_workers=4) as pool:
        codes = list(
            pool.map(
                lambda _: add(client, auth, ready_atmosphere).status_code, range(4)
            )
        )

    assert sorted(codes) == [202, 409, 409, 409]
    assert len(scene()) == MAX_REVIEW_LAYERS
    assert len({e["label"].casefold() for e in scene()}) == MAX_REVIEW_LAYERS
    refused = duplicate(client, auth, scene()[0]["id"])
    assert refused.status_code == 409
    assert str(MAX_REVIEW_LAYERS) in refused.json()["detail"]


@pytest.mark.parametrize("description", ["", "   ", "x" * 501])
def test_adding_validates_the_description(
    client, auth, ready_atmosphere, description
):
    assert add(client, auth, ready_atmosphere, description).status_code == 422


def test_only_a_finished_scene_takes_new_layers(client, auth):
    atmosphere_id = client.post(
        "/api/atmospheres", headers=auth, json={"prompt": "a rainy library"}
    ).json()["data"]["id"]

    assert add(client, auth, atmosphere_id).status_code == 409


def test_adding_and_duplicating_are_scoped_to_the_owner(
    client, register, ready_atmosphere, scene
):
    other = {"Authorization": f"Bearer {register(email='other@halcyon.test')}"}

    assert add(client, other, ready_atmosphere).status_code == 404
    assert duplicate(client, other, scene()[0]["id"]).status_code == 404
    assert len(scene()) == 2
