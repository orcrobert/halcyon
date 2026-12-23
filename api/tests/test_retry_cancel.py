import base64
import json
import threading

import pytest
from conftest import DECOMPOSED, FakeResponse, wav_bytes


@pytest.fixture
def llm(monkeypatch, stub_pipeline):
    calls = []

    def complete(*_args):
        calls.append(1)
        return json.dumps(DECOMPOSED)

    monkeypatch.setattr("api.app.services.decomposer.complete_json", complete)
    return calls


@pytest.fixture
def gpu(monkeypatch, stub_pipeline):
    import api.app.services.generator as generator_module

    class Generator:
        def __init__(self) -> None:
            self.calls = 0
            self.during: list = []

        def post(self, url, **kwargs):
            self.calls += 1
            if self.during:
                self.during.pop(0)()
            return FakeResponse(
                {
                    "elements": [
                        {**element, "audio_b64": base64.b64encode(wav_bytes(seed=i)).decode()}
                        for i, element in enumerate(kwargs["json"]["elements"])
                    ]
                }
            )

    fake = Generator()
    monkeypatch.setattr(generator_module.requests, "post", fake.post)
    return fake


def drop_connection():
    raise ConnectionError("connection dropped")


def create(client, auth, **extra) -> int:
    response = client.post(
        "/api/atmospheres", headers=auth, json={"prompt": "a rainy library", **extra}
    )
    assert response.status_code == 202
    return response.json()["data"]["id"]


def run_latest(client) -> None:
    from api.app.services.pipeline import run_generation

    run_generation(*client.app.state.worker.runs[-1])


def show(client, auth, atmosphere_id) -> dict:
    return client.get(f"/api/atmospheres/{atmosphere_id}", headers=auth).json()["data"]


def cancel(client, auth, atmosphere_id):
    return client.post(f"/api/atmospheres/{atmosphere_id}/cancel", headers=auth)


def retry(client, auth, atmosphere_id, query=""):
    return client.post(f"/api/atmospheres/{atmosphere_id}/retry{query}", headers=auth)


def audio_files(atmosphere_id) -> list:
    from api.app.services import storage

    directory = storage.atmosphere_dir(atmosphere_id)
    return sorted(directory.iterdir()) if directory.is_dir() else []


def style_payload() -> dict:
    return {
        "audio_b64": base64.b64encode(wav_bytes(seconds=3.0)).decode(),
        "name": "clip",
        "start_s": 0,
        "end_s": 3,
    }


def test_a_retry_reuses_the_plan_without_asking_the_llm_again(client, auth, llm, gpu):
    gpu.during.append(drop_connection)
    atmosphere_id = create(client, auth, duration_s=20, style=style_payload())
    run_latest(client)

    failed = show(client, auth, atmosphere_id)
    assert failed["status"] == "failed"
    assert failed["has_plan"] is True

    response = retry(client, auth, atmosphere_id)
    assert response.status_code == 202
    queued = response.json()["data"]
    assert (queued["status"], queued["error"], queued["progress"]) == ("pending", None, 0)
    assert queued["current_stage"] is None
    assert queued["duration_s"] == 20
    assert queued["created_at"] == failed["created_at"]
    assert queued["started_at"] > failed["started_at"]
    assert queued["style"]["name"] == "clip"

    run_latest(client)

    body = show(client, auth, atmosphere_id)
    assert body["status"] == "ready"
    assert len(body["elements"]) == 2
    assert len(llm) == 1
    assert body["timings"]["decompose_s"] >= 0


def test_a_retry_can_ask_for_a_fresh_plan(client, auth, llm, gpu):
    gpu.during.append(drop_connection)
    atmosphere_id = create(client, auth)
    run_latest(client)

    response = retry(client, auth, atmosphere_id, "?fresh_plan=true")
    assert response.json()["data"]["has_plan"] is False
    run_latest(client)

    assert show(client, auth, atmosphere_id)["status"] == "ready"
    assert len(llm) == 2


def test_two_rapid_retries_queue_one_run(client, auth, llm, gpu):
    gpu.during.append(drop_connection)
    atmosphere_id = create(client, auth)
    run_latest(client)
    worker = client.app.state.worker
    worker.submitted.clear()

    first = retry(client, auth, atmosphere_id)
    second = retry(client, auth, atmosphere_id)

    assert (first.status_code, second.status_code) == (202, 409)
    assert worker.submitted == [atmosphere_id]


def test_only_a_stopped_atmosphere_can_be_retried(client, auth, ready_atmosphere):
    pending = create(client, auth)

    assert retry(client, auth, pending).status_code == 409
    assert retry(client, auth, ready_atmosphere).status_code == 409
    assert cancel(client, auth, ready_atmosphere).status_code == 409


def test_cancel_and_retry_are_scoped_to_the_owner(client, auth, register):
    other = {"Authorization": f"Bearer {register('other@halcyon.test', 'Other')}"}
    atmosphere_id = create(client, auth)

    assert cancel(client, other, atmosphere_id).status_code == 404
    assert cancel(client, auth, atmosphere_id).status_code == 200
    assert retry(client, other, atmosphere_id).status_code == 404
    assert client.post(f"/api/atmospheres/{atmosphere_id}/retry").status_code == 401
    assert client.post(f"/api/atmospheres/{atmosphere_id}/cancel").status_code == 401
    assert show(client, auth, atmosphere_id)["status"] == "cancelled"


def test_a_cancelled_queued_job_is_skipped(client, auth, llm, gpu):
    atmosphere_id = create(client, auth)

    response = cancel(client, auth, atmosphere_id)
    assert response.json()["data"]["status"] == "cancelled"
    assert cancel(client, auth, atmosphere_id).status_code == 409
    run_latest(client)

    assert show(client, auth, atmosphere_id)["status"] == "cancelled"
    assert (len(llm), gpu.calls) == (0, 0)


def test_a_plan_that_arrives_after_cancel_is_discarded(client, auth, monkeypatch, gpu):
    atmosphere_id = create(client, auth)

    def complete(*_args):
        cancel(client, auth, atmosphere_id)
        return json.dumps(DECOMPOSED)

    monkeypatch.setattr("api.app.services.decomposer.complete_json", complete)
    run_latest(client)

    body = show(client, auth, atmosphere_id)
    assert (body["status"], body["has_plan"], body["error"]) == ("cancelled", False, None)
    assert gpu.calls == 0


def test_cancel_during_the_generator_call_discards_the_audio(client, auth, llm, gpu):
    from api.app.services import storage

    atmosphere_id = create(client, auth, style=style_payload())
    gpu.during.append(lambda: cancel(client, auth, atmosphere_id))
    run_latest(client)

    body = show(client, auth, atmosphere_id)
    assert (body["status"], body["elements"], body["has_plan"]) == ("cancelled", [], True)
    assert audio_files(atmosphere_id) == []
    assert storage.read_style(atmosphere_id) is not None


def test_a_superseded_run_never_writes_over_its_retry(client, auth, llm, gpu):
    from api.app.services.pipeline import run_generation

    atmosphere_id = create(client, auth)

    def cancel_then_retry():
        cancel(client, auth, atmosphere_id)
        retry(client, auth, atmosphere_id)

    gpu.during.append(cancel_then_retry)
    stale = client.app.state.worker.runs[-1]
    run_generation(*stale)

    queued = show(client, auth, atmosphere_id)
    assert (queued["status"], queued["elements"]) == ("pending", [])
    assert audio_files(atmosphere_id) == []

    run_generation(*stale)
    assert gpu.calls == 1

    run_latest(client)
    body = show(client, auth, atmosphere_id)
    assert body["status"] == "ready"
    assert len(body["elements"]) == 2
    assert gpu.calls == 2


def test_a_retry_that_finished_first_survives_the_old_run(client, auth, llm, gpu):
    atmosphere_id = create(client, auth)
    winner = {}

    def overtake():
        cancel(client, auth, atmosphere_id)
        retry(client, auth, atmosphere_id)
        run_latest(client)
        winner.update(show(client, auth, atmosphere_id))

    gpu.during.append(overtake)
    stale = client.app.state.worker.runs[-1]

    from api.app.services.pipeline import run_generation

    run_generation(*stale)

    body = show(client, auth, atmosphere_id)
    assert winner["status"] == "ready"
    assert body == winner
    assert len(audio_files(atmosphere_id)) >= 2


def test_an_old_run_that_fails_leaves_the_retry_queued(client, auth, llm, gpu):
    atmosphere_id = create(client, auth)

    def cancel_retry_then_drop():
        cancel(client, auth, atmosphere_id)
        retry(client, auth, atmosphere_id)
        drop_connection()

    gpu.during.append(cancel_retry_then_drop)
    stale = client.app.state.worker.runs[-1]

    from api.app.services.pipeline import run_generation

    run_generation(*stale)

    body = show(client, auth, atmosphere_id)
    assert (body["status"], body["error"]) == ("pending", None)


def test_cancel_just_before_saving_wins(client, auth, llm, gpu, monkeypatch):
    import api.app.services.pipeline as pipeline

    atmosphere_id = create(client, auth)
    analyze = pipeline.analyze
    outcome = []

    def analyze_then_cancel(elements):
        result = analyze(elements)
        outcome.append(cancel(client, auth, atmosphere_id).status_code)
        return result

    monkeypatch.setattr(pipeline, "analyze", analyze_then_cancel)
    run_latest(client)

    body = show(client, auth, atmosphere_id)
    assert outcome == [200]
    assert (body["status"], body["elements"]) == ("cancelled", [])
    assert audio_files(atmosphere_id) == []


def test_cancel_while_saving_loses(client, auth, llm, gpu, monkeypatch):
    from api.app.services import storage

    atmosphere_id = create(client, auth)
    write = storage.write_element_audio
    outcome = []
    requests = []

    def write_while_cancelling(*args):
        if not requests:
            requests.append(
                threading.Thread(
                    target=lambda: outcome.append(
                        cancel(client, auth, atmosphere_id).status_code
                    )
                )
            )
            requests[0].start()
        return write(*args)

    monkeypatch.setattr(storage, "write_element_audio", write_while_cancelling)
    run_latest(client)
    requests[0].join(timeout=15)

    body = show(client, auth, atmosphere_id)
    assert outcome == [409]
    assert body["status"] == "ready"
    assert len(body["elements"]) == 2


def test_cancel_stops_the_wait_for_the_generator(client, auth, llm, gpu, monkeypatch):
    import api.app.services.pipeline as pipeline

    atmosphere_id = create(client, auth)
    released = threading.Event()

    def never_ready(_url, _on_wait, stop):
        cancel(client, auth, atmosphere_id)
        if stop.wait(timeout=10):
            released.set()

    monkeypatch.setattr(pipeline, "wait_until_ready", never_ready)
    monkeypatch.setattr(pipeline, "WAKE_TICK_S", 0.01)
    run_latest(client)

    assert released.wait(timeout=5)
    assert show(client, auth, atmosphere_id)["status"] == "cancelled"
    assert gpu.calls == 0


def test_a_stopped_readiness_wait_probes_no_more(monkeypatch):
    import api.app.services.generator as generator_module

    stop = threading.Event()
    probes = []

    def probe(_url):
        probes.append(1)
        stop.set()
        return "starting", None, None

    monkeypatch.setattr(generator_module, "probe", probe)

    assert generator_module.wait_until_ready("http://gpu", stop=stop) is False
    assert len(probes) == 1


def test_deleting_a_cancelled_scene_mid_run_leaves_nothing(client, auth, llm, gpu):
    from api.app.services import storage

    atmosphere_id = create(client, auth, style=style_payload())

    def cancel_then_delete():
        cancel(client, auth, atmosphere_id)
        client.delete(f"/api/atmospheres/{atmosphere_id}", headers=auth)

    gpu.during.append(cancel_then_delete)
    run_latest(client)

    assert audio_files(atmosphere_id) == []
    assert storage.read_style(atmosphere_id) is None


@pytest.fixture
def reviewing(client, auth, llm, gpu):
    client.put("/api/settings", headers=auth, json={"review_decomposition": True})
    atmosphere_id = create(client, auth)
    run_latest(client)
    assert show(client, auth, atmosphere_id)["status"] == "awaiting_review"
    return atmosphere_id


def confirm(client, auth, atmosphere_id):
    return client.put(
        f"/api/atmospheres/{atmosphere_id}/decomposition",
        headers=auth,
        json={"elements": DECOMPOSED["elements"]},
    )


def test_a_cancelled_review_is_reviewed_again_on_retry(client, auth, llm, gpu, reviewing):
    assert cancel(client, auth, reviewing).status_code == 200
    assert confirm(client, auth, reviewing).status_code == 409

    retry(client, auth, reviewing)
    run_latest(client)

    body = show(client, auth, reviewing)
    assert body["status"] == "awaiting_review"
    assert len(body["decomposition"]) == 2
    assert (len(llm), gpu.calls) == (1, 0)


def test_a_confirmed_plan_is_not_reviewed_again_on_retry(
    client, auth, llm, gpu, reviewing
):
    gpu.during.append(drop_connection)
    confirm(client, auth, reviewing)
    run_latest(client)

    retry(client, auth, reviewing)
    run_latest(client)

    assert show(client, auth, reviewing)["status"] == "ready"
    assert len(llm) == 1


def test_a_revision_that_arrives_after_cancel_is_discarded(
    client, auth, reviewing, monkeypatch
):
    def complete(*_args):
        cancel(client, auth, reviewing)
        return json.dumps(DECOMPOSED)

    monkeypatch.setattr("api.app.services.decomposer.complete_json", complete)
    response = client.post(
        f"/api/atmospheres/{reviewing}/decomposition/revise",
        headers=auth,
        json={"feedback": "warmer", "elements": DECOMPOSED["elements"]},
    )

    assert response.status_code == 409
    assert show(client, auth, reviewing)["status"] == "cancelled"


def test_a_restart_leaves_runs_retryable_and_cancelled_ones_cancelled(client, auth):
    from api.app.db import session_scope
    from api.app.services.updates import busy_reason
    from api.app.worker import reclaim_interrupted

    stranded = create(client, auth)
    stopped = create(client, auth)
    cancel(client, auth, stopped)

    assert reclaim_interrupted() == 1
    assert show(client, auth, stranded)["status"] == "failed"
    assert show(client, auth, stopped)["status"] == "cancelled"
    with session_scope() as session:
        assert busy_reason(session) is None
    assert retry(client, auth, stranded).status_code == 202


def test_init_db_adds_the_run_columns_to_existing_atmospheres(client, auth, stub_pipeline):
    from sqlalchemy import inspect, text

    from api.app.db import get_engine, init_db

    atmosphere_id = create(client, auth)
    engine = get_engine()
    with engine.begin() as connection:
        for column in ("run_token", "plan_unreviewed", "queued_at"):
            connection.execute(text(f"ALTER TABLE atmospheres DROP COLUMN {column}"))

    init_db()

    columns = {c["name"] for c in inspect(engine).get_columns("atmospheres")}
    assert {"run_token", "plan_unreviewed", "queued_at"} <= columns
    assert cancel(client, auth, atmosphere_id).status_code == 200
    assert retry(client, auth, atmosphere_id).status_code == 202


def test_the_worker_hands_the_run_token_to_the_job():
    from api.app.worker import GenerationWorker

    seen = []
    done = threading.Event()

    def handler(atmosphere_id, run_token):
        seen.append((atmosphere_id, run_token))
        done.set()

    worker = GenerationWorker(handler)
    worker.start()
    worker.submit(7, "token")

    assert done.wait(timeout=5)
    worker.stop()
    assert seen == [(7, "token")]
