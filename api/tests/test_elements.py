import pytest


@pytest.fixture
def element(client, auth, ready_atmosphere):
    return client.get(f"/api/atmospheres/{ready_atmosphere}", headers=auth).json()[
        "data"
    ]["elements"][0]


@pytest.fixture
def other(client, register):
    return {"Authorization": f"Bearer {register(email='other@halcyon.test')}"}


def test_patch_updates_mix_parameters(client, auth, element):
    response = client.patch(
        f"/api/elements/{element['id']}",
        headers=auth,
        json={"volume": 1.4, "pan": -0.5, "depth": 0.25, "tuning_hz": 432},
    )

    assert response.status_code == 200
    body = response.json()["data"]
    assert body["volume"] == 1.4
    assert body["pan"] == -0.5
    assert body["depth"] == 0.25
    assert body["tuning_hz"] == 432


def test_patch_leaves_the_original_snapshot_alone(client, auth, element):
    body = client.patch(
        f"/api/elements/{element['id']}", headers=auth, json={"volume": 1.9}
    ).json()["data"]

    assert body["original"]["volume"] == element["volume"]


def test_patch_accepts_eq_bands(client, auth, element):
    bands = [
        {"type": "lowshelf", "freq": 200, "gain": -3.5, "q": 0.7},
        {"type": "peaking", "freq": 1000, "gain": 2.0, "q": 1.0},
        {"type": "highshelf", "freq": 8000, "gain": 1.5, "q": 0.7},
    ]

    body = client.patch(
        f"/api/elements/{element['id']}", headers=auth, json={"eq_json": bands}
    ).json()["data"]

    assert body["eq_json"] == bands


def test_patch_keeps_where_a_mixer_band_came_from(client, auth, element):
    bands = [
        {"type": "peaking", "freq": 520, "gain": -2.4, "q": 1.36, "source": "masking"},
        {"type": "lowshelf", "freq": 200, "gain": 0.0, "q": 0.7},
    ]

    body = client.patch(
        f"/api/elements/{element['id']}", headers=auth, json={"eq_json": bands}
    ).json()["data"]

    assert body["eq_json"] == bands


def test_a_layer_starts_unmuted(element):
    assert element["muted"] is False


def test_muting_persists_and_leaves_the_volume_alone(
    client, auth, ready_atmosphere, element
):
    client.patch(
        f"/api/elements/{element['id']}", headers=auth, json={"muted": True}
    )

    stored = client.get(
        f"/api/atmospheres/{ready_atmosphere}", headers=auth
    ).json()["data"]["elements"][0]

    assert stored["muted"] is True
    assert stored["volume"] == element["volume"]


def test_patching_other_controls_keeps_a_layer_muted(client, auth, element):
    url = f"/api/elements/{element['id']}"
    client.patch(url, headers=auth, json={"muted": True})

    body = client.patch(url, headers=auth, json={"pan": 0.5}).json()["data"]

    assert body["muted"] is True


def test_unmuting_keeps_the_volume(client, auth, element):
    url = f"/api/elements/{element['id']}"
    client.patch(url, headers=auth, json={"volume": 1.2, "muted": True})

    body = client.patch(url, headers=auth, json={"muted": False}).json()["data"]

    assert body["muted"] is False
    assert body["volume"] == 1.2


@pytest.mark.parametrize(
    "payload",
    [
        {"volume": 2.5},
        {"volume": -0.1},
        {"pan": 1.5},
        {"pan": -1.5},
        {"depth": 1.2},
        {"tuning_hz": 100},
        {"tuning_hz": 900},
        {"eq_json": [{"type": "notch", "freq": 200, "gain": 0, "q": 1}]},
        {"eq_json": [{"type": "peaking", "freq": -10, "gain": 0, "q": 1}]},
        {"eq_json": [{"type": "peaking", "freq": 500, "gain": 0, "q": 1, "source": "llm"}]},
    ],
)
def test_patch_rejects_out_of_range_values(client, auth, element, payload):
    response = client.patch(f"/api/elements/{element['id']}", headers=auth, json=payload)

    assert response.status_code == 422


def test_reset_restores_the_original_mix(client, auth, element):
    client.patch(
        f"/api/elements/{element['id']}",
        headers=auth,
        json={
            "volume": 0.1,
            "pan": 0.9,
            "depth": 0.8,
            "tuning_hz": 400,
            "muted": True,
        },
    )

    body = client.post(f"/api/elements/{element['id']}/reset", headers=auth).json()["data"]

    assert body["volume"] == element["original"]["volume"]
    assert body["pan"] == element["original"]["pan"]
    assert body["depth"] == element["original"]["depth"]
    assert body["eq_json"] == element["original"]["eq_json"]
    assert body["tuning_hz"] == 400
    assert body["muted"] is False


def _set_element(element_id: int, **fields) -> None:
    from api.app.db import session_scope
    from api.app.models.tables import Element

    with session_scope() as session:
        row = session.get(Element, element_id)
        for name, value in fields.items():
            setattr(row, name, value)
        session.add(row)
        session.commit()


def _scene(client, auth, atmosphere_id: int) -> list[dict]:
    return client.get(f"/api/atmospheres/{atmosphere_id}", headers=auth).json()[
        "data"
    ]["elements"]


def _edit_all(client, auth, atmosphere_id: int) -> None:
    for row in _scene(client, auth, atmosphere_id):
        client.patch(
            f"/api/elements/{row['id']}",
            headers=auth,
            json={
                "volume": 0.05,
                "pan": 0.9,
                "depth": 0.9,
                "tuning_hz": 432,
                "muted": True,
                "eq_json": [{"type": "lowshelf", "freq": 200, "gain": 4, "q": 0.7}],
            },
        )


def test_scene_reset_restores_every_layer_and_keeps_tuning(
    client, auth, ready_atmosphere
):
    _edit_all(client, auth, ready_atmosphere)

    response = client.post(f"/api/atmospheres/{ready_atmosphere}/reset", headers=auth)

    assert response.status_code == 200
    for row in response.json()["data"]["elements"]:
        for field in ("volume", "pan", "depth", "eq_json"):
            assert row[field] == row["original"][field]
        assert row["muted"] is False
        assert row["tuning_hz"] == 432
    assert _scene(client, auth, ready_atmosphere) == response.json()["data"]["elements"]


def test_scene_reset_is_scoped_to_the_owner(client, auth, ready_atmosphere, other):
    _edit_all(client, auth, ready_atmosphere)

    response = client.post(f"/api/atmospheres/{ready_atmosphere}/reset", headers=other)

    assert response.status_code == 404
    assert all(row["muted"] for row in _scene(client, auth, ready_atmosphere))


def test_reset_is_refused_while_a_layer_regenerates(
    client, auth, ready_atmosphere, element
):
    _edit_all(client, auth, ready_atmosphere)
    _set_element(element["id"], status="regenerating")

    assert client.post(
        f"/api/elements/{element['id']}/reset", headers=auth
    ).status_code == 409
    assert client.post(
        f"/api/atmospheres/{ready_atmosphere}/reset", headers=auth
    ).status_code == 409
    assert all(row["muted"] for row in _scene(client, auth, ready_atmosphere))


def test_reset_skips_a_failed_layer_without_audio(
    client, auth, ready_atmosphere, element
):
    _edit_all(client, auth, ready_atmosphere)
    _set_element(element["id"], status="failed", audio_path="")

    assert client.post(
        f"/api/elements/{element['id']}/reset", headers=auth
    ).status_code == 409
    rows = client.post(
        f"/api/atmospheres/{ready_atmosphere}/reset", headers=auth
    ).json()["data"]["elements"]

    assert [row["muted"] for row in rows] == [True, False]


def test_a_failed_layer_that_kept_its_audio_can_be_reset(client, auth, element):
    _set_element(element["id"], status="failed")

    assert client.post(
        f"/api/elements/{element['id']}/reset", headers=auth
    ).status_code == 200


def test_elements_are_scoped_to_their_owner(client, element, other):
    assert client.patch(
        f"/api/elements/{element['id']}", headers=other, json={"volume": 1.0}
    ).status_code == 404
    assert client.post(f"/api/elements/{element['id']}/reset", headers=other).status_code == 404
    assert client.get(f"/api/elements/{element['id']}/audio", headers=other).status_code == 404


def test_audio_requires_authentication(client, element):
    assert client.get(f"/api/elements/{element['id']}/audio").status_code == 401


def test_missing_audio_file_returns_404(client, auth, element):
    from api.app.db import session_scope
    from api.app.models.tables import Element
    from api.app.services import storage

    with session_scope() as session:
        relative_path = session.get(Element, element["id"]).audio_path

    storage.resolve_audio(relative_path).unlink()

    assert client.get(f"/api/elements/{element['id']}/audio", headers=auth).status_code == 404


def test_audio_path_cannot_escape_the_storage_root():
    import pytest

    from api.app.services import storage

    with pytest.raises(ValueError):
        storage.resolve_audio("../../etc/passwd")


def test_delete_removes_the_element_and_its_audio(client, auth, ready_atmosphere, element):
    from api.app.services import storage

    path = storage.resolve_audio(_audio_path(element["id"]))
    assert path.is_file()

    response = client.delete(f"/api/elements/{element['id']}", headers=auth)

    assert response.status_code == 204
    assert not path.exists()

    remaining = client.get(f"/api/atmospheres/{ready_atmosphere}", headers=auth).json()[
        "data"
    ]["elements"]
    assert [e["id"] for e in remaining] == [element["id"] + 1]


def test_delete_refuses_to_empty_an_atmosphere(client, auth, ready_atmosphere):
    elements = client.get(f"/api/atmospheres/{ready_atmosphere}", headers=auth).json()[
        "data"
    ]["elements"]

    assert client.delete(f"/api/elements/{elements[0]['id']}", headers=auth).status_code == 204
    response = client.delete(f"/api/elements/{elements[1]['id']}", headers=auth)

    assert response.status_code == 409
    assert "at least one" in response.json()["detail"]


def test_delete_is_scoped_to_the_owner(client, auth, other, element):
    assert client.delete(f"/api/elements/{element['id']}", headers=other).status_code == 404
    assert client.get(f"/api/elements/{element['id']}/audio", headers=auth).status_code == 200


def _audio_path(element_id: int) -> str:
    from api.app.db import session_scope
    from api.app.models.tables import Element

    with session_scope() as session:
        return session.get(Element, element_id).audio_path
