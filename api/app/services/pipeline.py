import io
import logging
import tempfile
import threading
import time
from pathlib import Path

import soundfile as sf
from sqlalchemy.orm.exc import ObjectDeletedError, StaleDataError
from sqlmodel import Session

from api.app.config import DEFAULT_DURATION_S
from api.app.db import session_scope
from api.app.models.tables import Atmosphere, Element, utcnow
from api.app.services import storage
from api.app.services.decomposer import compose_element, decompose, refine_element
from api.app.services.generator import WAKE_TICK_S, generate, wait_until_ready
from api.app.services.layers import (
    lock_scene,
    pending_description,
    remember_spec,
    stored_spec,
    unique_label,
)
from api.app.services.quality import check_results
from api.app.services.runconfig import resolve_config
from api.app.services.runs import ANY_RUN, RUNNING, transition
from api.app.services.stages import (
    PERSISTING_DETAIL,
    REVIEW_DETAIL,
    STAGE_PROGRESS,
    decomposing_detail,
    generating_detail,
    mixing_detail,
    waking_detail,
)
from mixer.core import analyze
from mixer.effects.looping import pad_for_looping
from mixer.effects.takes import match_take

logger = logging.getLogger(__name__)

class RunSuperseded(Exception):
    pass


def _holds_run(session: Session, atmosphere: Atmosphere) -> bool:
    return transition(
        session, atmosphere.id, RUNNING, held_by=session.info.get("run_token", ANY_RUN)
    )


def _require_run(session: Session, atmosphere: Atmosphere) -> None:
    if not _holds_run(session, atmosphere):
        raise RunSuperseded


def _set_stage(
    session: Session, atmosphere: Atmosphere, stage: str, detail: str | None = None
) -> None:
    _require_run(session, atmosphere)
    atmosphere.status = "generating"
    atmosphere.current_stage = stage
    atmosphere.stage_detail = detail
    atmosphere.progress = STAGE_PROGRESS[stage]
    atmosphere.updated_at = utcnow()
    session.add(atmosphere)
    session.commit()


def _set_detail(session: Session, atmosphere: Atmosphere, detail: str) -> None:
    _require_run(session, atmosphere)
    atmosphere.stage_detail = detail
    atmosphere.updated_at = utcnow()
    session.add(atmosphere)
    session.commit()


def _wake_generator(session: Session, atmosphere: Atmosphere, config) -> None:
    state = {"status": "waiting"}

    def on_wait(probe_status: str, _elapsed_s: int) -> None:
        state["status"] = probe_status

    _set_stage(session, atmosphere, "waking", waking_detail(config, "waiting", 0))

    started = time.monotonic()
    stop = threading.Event()
    probing = threading.Thread(
        target=wait_until_ready,
        args=(config.generator_url, on_wait),
        kwargs={"stop": stop},
        daemon=True,
    )
    probing.start()

    try:
        while probing.is_alive():
            probing.join(WAKE_TICK_S)
            if not probing.is_alive():
                break
            elapsed = int(time.monotonic() - started)
            _set_detail(
                session, atmosphere, waking_detail(config, state["status"], elapsed)
            )
    finally:
        stop.set()


def _fail(session: Session, atmosphere: Atmosphere, message: str) -> None:
    atmosphere.status = "failed"
    atmosphere.current_stage = None
    atmosphere.stage_detail = None
    atmosphere.error = message
    atmosphere.updated_at = utcnow()
    session.add(atmosphere)
    session.commit()


def _wants_review(atmosphere: Atmosphere) -> bool:
    preferences = atmosphere.user.preferences
    return bool(preferences is not None and preferences.review_decomposition)


def _save_plan(
    session: Session,
    atmosphere: Atmosphere,
    decomposed: dict,
    timings: dict[str, float],
) -> None:
    _require_run(session, atmosphere)
    atmosphere.decomposed_json = {
        "atmosphere": decomposed.get("atmosphere"),
        "elements": decomposed["elements"],
    }
    if not atmosphere.title:
        atmosphere.title = decomposed.get("atmosphere")
    atmosphere.plan_unreviewed = _wants_review(atmosphere)
    atmosphere.timings_json = dict(timings)
    atmosphere.updated_at = utcnow()
    session.add(atmosphere)
    session.commit()


def _await_review(session: Session, atmosphere: Atmosphere) -> None:
    _require_run(session, atmosphere)
    atmosphere.status = "awaiting_review"
    atmosphere.current_stage = "reviewing"
    atmosphere.stage_detail = REVIEW_DETAIL
    atmosphere.progress = STAGE_PROGRESS["reviewing"]
    atmosphere.updated_at = utcnow()
    session.add(atmosphere)
    session.commit()


def _stored_audio(element: dict, wav, sr) -> bytes:
    buffer = io.BytesIO()
    stored = wav if element.get("playback") == "oneshot" else pad_for_looping(wav, sr)
    sf.write(buffer, stored.T, sr, format="WAV")
    return buffer.getvalue()


def _write_takes(element: dict, scratch: Path, stem: str) -> None:
    paths = []
    for number, audio in enumerate(element.pop("takes_audio", None) or [], start=1):
        path = scratch / f"{stem}_take{number}.wav"
        path.write_bytes(audio)
        paths.append(str(path))
    element["takes"] = paths


def _store_takes(
    atmosphere_id: int, position: int, label: str, element: dict, wav, sr: int
) -> list[dict] | None:
    stored = []
    for number, path in enumerate(element.get("takes") or [], start=1):
        take, take_sr = sf.read(path, always_2d=True)
        if take_sr != sr:
            logger.warning("Skipping a take of %r at %s Hz", label, take_sr)
            continue
        matched = match_take(take.T, sr, wav)
        stored.append({
            "path": storage.write_element_audio(
                atmosphere_id, position, label, _stored_audio(element, matched, sr), number
            ),
            "duration_s": matched.shape[-1] / sr,
        })
    return stored or None


def _persist(
    session: Session,
    atmosphere: Atmosphere,
    valid: list[dict],
    wavs: list,
    srs: list[int],
    timings: dict[str, float],
    started: float,
) -> None:
    persist_started = time.perf_counter()
    encoded = [
        _stored_audio(element, wav, sr) for element, wav, sr in zip(valid, wavs, srs)
    ]

    _require_run(session, atmosphere)
    atmosphere.elements.clear()
    session.flush()

    storage.delete_atmosphere_audio(atmosphere.id)

    for position, (element, wav, sr, audio) in enumerate(
        zip(valid, wavs, srs, encoded)
    ):
        audio_path = storage.write_element_audio(
            atmosphere.id, position, element["label"], audio
        )

        volume = float(element.get("volume", 0.8))
        pan = float(element.get("pan", 0.0))
        depth = float(element.get("depth", 0.0))
        eq_json = element.get("eq_json")
        takes = _store_takes(
            atmosphere.id, position, element["label"], element, wav, sr
        )

        session.add(
            Element(
                atmosphere_id=atmosphere.id,
                position=position,
                label=element["label"],
                type=element.get("type", "sound"),
                prompt=element.get("prompt", ""),
                audio_path=audio_path,
                duration_s=wav.shape[-1] / sr,
                playback=element.get("playback"),
                clip_s=element.get("clip_s"),
                interval_min_s=element.get("interval_min_s"),
                interval_max_s=element.get("interval_max_s"),
                source=element.get("source"),
                source_json=element.get("source_json"),
                quality_json=element.get("quality"),
                takes_json=takes,
                volume=volume,
                pan=pan,
                depth=depth,
                eq_json=eq_json,
                original_volume=volume,
                original_pan=pan,
                original_depth=depth,
                original_eq_json=eq_json,
            )
        )

    atmosphere.timings_json = {
        **timings,
        "persist_s": round(time.perf_counter() - persist_started, 3),
        "total_s": round(time.perf_counter() - started, 3),
    }
    atmosphere.status = "ready"
    atmosphere.current_stage = None
    atmosphere.stage_detail = None
    atmosphere.progress = 100
    atmosphere.error = None
    atmosphere.generated_at = utcnow()
    atmosphere.updated_at = utcnow()
    session.add(atmosphere)
    session.commit()


def _clip_seconds(path: Path) -> float:
    try:
        info = sf.info(str(path))
    except Exception:
        return 0.0
    return info.frames / info.samplerate if info.samplerate else 0.0


def _mark_element(
    session: Session, element: Element, status: str, error: str | None
) -> None:
    element.status = status
    element.error = error
    element.atmosphere.updated_at = utcnow()
    session.add(element)
    session.commit()


def _stored_payload(element: Element) -> dict | None:
    try:
        path = storage.resolve_audio(element.audio_path)
    except ValueError:
        return None
    if not path.is_file():
        return None
    return {
        "label": element.label,
        "type": element.type,
        "prompt": element.prompt,
        "role": stored_spec(element.atmosphere, element.label)["role"],
        "playback": element.playback or "loop",
        "file": str(path),
        "looped": True,
    }


def _apply_mix(element: Element, payload: dict, regenerated: bool) -> None:
    volume = float(payload.get("volume", 0.8))
    pan = float(payload.get("pan", 0.0))
    depth = float(payload.get("depth", 0.0))
    eq_json = payload.get("eq_json")

    if regenerated or element.volume == element.original_volume:
        element.volume = volume
    if regenerated or element.pan == element.original_pan:
        element.pan = pan
    if regenerated or element.depth == element.original_depth:
        element.depth = depth
    if regenerated or element.eq_json == element.original_eq_json:
        element.eq_json = eq_json

    element.original_volume = volume
    element.original_pan = pan
    element.original_depth = depth
    element.original_eq_json = eq_json


def _discard_atmosphere_files(atmosphere_id: int) -> None:
    storage.delete_atmosphere_audio(atmosphere_id)
    storage.delete_style(atmosphere_id)


def _compose_layer(
    session: Session, element: Element, description: str, config
) -> dict:
    atmosphere = element.atmosphere
    composed = compose_element(
        description,
        atmosphere.prompt,
        [row.label for row in atmosphere.elements if row.id != element.id],
        config,
        atmosphere.use_events is not False,
    )
    spec = {
        key: composed.get(key)
        for key in (
            "label",
            "type",
            "role",
            "frequency",
            "prompt",
            "playback",
            "interval_min_s",
            "interval_max_s",
        )
    }
    lock_scene(session, atmosphere)
    spec["label"] = unique_label(atmosphere, str(spec["label"]), element.id)
    element.label = spec["label"]
    element.type = spec["type"]
    element.prompt = spec["prompt"]
    element.playback = spec["playback"]
    element.interval_min_s = spec["interval_min_s"]
    element.interval_max_s = spec["interval_max_s"]
    element.source_json = None
    remember_spec(atmosphere, spec)
    session.add(element)
    session.commit()
    return spec


def regenerate_element(element_id: int, feedback: str | None = None) -> None:
    with session_scope() as session:
        element = session.get(Element, element_id)
        if element is None:
            logger.warning("Element %s vanished before regeneration", element_id)
            return

        atmosphere = element.atmosphere
        atmosphere_id = atmosphere.id
        position = element.position
        config = resolve_config(
            atmosphere.user.preferences, atmosphere.user.generators
        )
        style = storage.read_style(atmosphere.id) if atmosphere.style_json else None

        started = time.perf_counter()
        timings: dict[str, float] = {}

        try:
            _mark_element(session, element, "regenerating", None)

            spec = {
                "label": element.label,
                "type": element.type,
                "prompt": element.prompt,
                **stored_spec(atmosphere, element.label),
                "playback": element.playback or "loop",
                "clip_s": element.clip_s,
                "interval_min_s": element.interval_min_s,
                "interval_max_s": element.interval_max_s,
            }
            description = pending_description(element)
            if description:
                request = f"{description}. {feedback}" if feedback else description
                spec = _compose_layer(session, element, request, config)
            elif feedback:
                spec = refine_element(
                    spec,
                    feedback,
                    atmosphere.prompt,
                    [row.label for row in atmosphere.elements if row.id != element.id],
                    config,
                    atmosphere.use_events is not False,
                )

            wait_until_ready(config.generator_url)
            mark = time.perf_counter()
            generated = check_results(
                generate(
                    {"elements": [spec]},
                    config,
                    atmosphere.duration_s or DEFAULT_DURATION_S,
                    style,
                )
            )
            timings["generate_s"] = round(time.perf_counter() - mark, 3)

            with tempfile.TemporaryDirectory(prefix="halcyon-") as scratch:
                fresh = Path(scratch) / "fresh.wav"
                fresh.write_bytes(generated[0].pop("audio"))
                _write_takes(generated[0], Path(scratch), "fresh")
                timings["audio_s"] = round(_clip_seconds(fresh), 3)

                mark = time.perf_counter()
                session.expire(atmosphere, ["elements"])
                jobs: list[tuple[Element, dict]] = []
                for row in atmosphere.elements:
                    if row.id == element.id:
                        jobs.append((
                            row,
                            {
                                **spec,
                                "file": str(fresh),
                                "takes": generated[0]["takes"],
                            },
                        ))
                        continue
                    payload = _stored_payload(row)
                    if payload is not None:
                        jobs.append((row, payload))

                owners = {id(payload): row for row, payload in jobs}
                valid, wavs, srs = analyze([payload for _, payload in jobs])

                session.expire_all()
                mixed = [
                    (owners[id(payload)], payload, wav, sr)
                    for payload, wav, sr in zip(valid, wavs, srs)
                    if owners[id(payload)] in atmosphere.elements
                ]
                if not any(row.id == element_id for row, _, _, _ in mixed):
                    raise ValueError("No usable audio came back from the generator")

                timings["mix_s"] = round(time.perf_counter() - mark, 3)

                for row, payload, wav, sr in mixed:
                    regenerated = row.id == element_id
                    if regenerated:
                        audio = _stored_audio(payload, wav, sr)
                        previous_path = row.audio_path
                        previous_takes = row.takes_json

                        row.label = unique_label(
                            atmosphere, payload["label"], row.id
                        )
                        row.type = payload.get("type", row.type)
                        row.prompt = payload.get("prompt", row.prompt)
                        row.playback = payload.get("playback")
                        row.clip_s = payload.get("clip_s")
                        row.interval_min_s = payload.get("interval_min_s")
                        row.interval_max_s = payload.get("interval_max_s")
                        row.source = payload.get("source")
                        row.source_json = payload.get("source_json")
                        row.quality_json = generated[0].get("quality")
                        row.quality_dismissed = None
                        row.audio_path = storage.write_element_audio(
                            atmosphere.id, row.position, row.label, audio
                        )
                        row.takes_json = _store_takes(
                            atmosphere.id, row.position, row.label, payload, wav, sr
                        )
                        row.duration_s = wav.shape[-1] / sr
                        row.version = (row.version or 1) + 1
                        row.status = "ready"
                        row.error = None
                        remember_spec(atmosphere, {**spec, "label": row.label})

                        if previous_path != row.audio_path:
                            storage.delete_element_audio(previous_path)
                        storage.delete_take_audio(
                            previous_takes,
                            {take["path"] for take in row.takes_json or []},
                        )

                    _apply_mix(row, payload, regenerated)
                    session.add(row)

                timings["total_s"] = round(time.perf_counter() - started, 3)
                atmosphere.timings_json = {
                    **(atmosphere.timings_json or {}),
                    "regenerate": timings,
                }
                atmosphere.updated_at = utcnow()
                session.add(atmosphere)
                session.commit()
        except Exception as exc:
            session.rollback()
            element = session.get(Element, element_id)
            if element is None:
                logger.info("Element %s was deleted during regeneration", element_id)
                if session.get(Atmosphere, atmosphere_id) is None:
                    _discard_atmosphere_files(atmosphere_id)
                else:
                    storage.delete_position_audio(atmosphere_id, position)
                return
            logger.exception("Regeneration failed for element %s", element_id)
            try:
                _mark_element(
                    session, element, "failed", str(exc) or exc.__class__.__name__
                )
            except (ObjectDeletedError, StaleDataError):
                session.rollback()


def run_generation(atmosphere_id: int, run_token: str | None = None) -> None:
    with session_scope() as session:
        atmosphere = session.get(Atmosphere, atmosphere_id)
        if atmosphere is None:
            logger.warning("Atmosphere %s vanished before generation", atmosphere_id)
            return

        if run_token is None:
            run_token = atmosphere.run_token
        if atmosphere.status not in RUNNING or atmosphere.run_token != run_token:
            logger.info("Skipping a stopped run of atmosphere %s", atmosphere_id)
            return
        session.info["run_token"] = run_token

        config = resolve_config(
            atmosphere.user.preferences, atmosphere.user.generators
        )
        style = storage.read_style(atmosphere.id) if atmosphere.style_json else None

        started = time.perf_counter()
        timings: dict[str, float] = {}

        try:
            _set_stage(session, atmosphere, "decomposing", decomposing_detail(config))
            stored = atmosphere.decomposed_json
            if stored:
                decomposed = stored
                reviewed_s = (atmosphere.timings_json or {}).get("decompose_s")
                if reviewed_s is not None:
                    timings["decompose_s"] = reviewed_s
            else:
                mark = time.perf_counter()
                decomposed = decompose(
                    atmosphere.prompt,
                    config,
                    atmosphere.use_events is not False,
                    style is not None,
                )
                timings["decompose_s"] = round(time.perf_counter() - mark, 3)
                _save_plan(session, atmosphere, decomposed, timings)

            if atmosphere.plan_unreviewed and _wants_review(atmosphere):
                _await_review(session, atmosphere)
                return

            mark = time.perf_counter()
            _wake_generator(session, atmosphere, config)
            timings["wake_s"] = round(time.perf_counter() - mark, 3)

            _set_stage(
                session,
                atmosphere,
                "generating",
                generating_detail(config, decomposed["elements"], style is not None),
            )
            mark = time.perf_counter()
            elements = check_results(
                generate(
                    decomposed,
                    config,
                    atmosphere.duration_s or DEFAULT_DURATION_S,
                    style,
                )
            )
            timings["generate_s"] = round(time.perf_counter() - mark, 3)

            _set_stage(session, atmosphere, "mixing", mixing_detail(elements))
            mark = time.perf_counter()
            with tempfile.TemporaryDirectory(prefix="halcyon-") as scratch:
                audio_s = 0.0
                for index, element in enumerate(elements):
                    path = Path(scratch) / f"{index:02d}.wav"
                    path.write_bytes(element.pop("audio"))
                    element["file"] = str(path)
                    _write_takes(element, Path(scratch), f"{index:02d}")
                    audio_s += _clip_seconds(path)

                valid, wavs, srs = analyze(elements)
                if not valid:
                    raise ValueError("No usable audio came back from the generator")

                timings["mix_s"] = round(time.perf_counter() - mark, 3)
                timings["audio_s"] = round(audio_s, 3)

                _set_stage(session, atmosphere, "persisting", PERSISTING_DETAIL)
                atmosphere.decomposed_json = {
                    "atmosphere": decomposed.get("atmosphere"),
                    "elements": [
                        {
                            k: v
                            for k, v in element.items()
                            if k not in ("file", "quality", "takes")
                        }
                        for element in valid
                    ],
                }
                if not atmosphere.title:
                    atmosphere.title = decomposed.get("atmosphere")

                _persist(session, atmosphere, valid, wavs, srs, timings, started)
        except Exception as exc:
            session.rollback()
            atmosphere = session.get(Atmosphere, atmosphere_id)
            if atmosphere is None:
                logger.info(
                    "Atmosphere %s was deleted during generation", atmosphere_id
                )
                _discard_atmosphere_files(atmosphere_id)
                return
            if not _holds_run(session, atmosphere):
                session.rollback()
                logger.info("Discarded a stopped run of atmosphere %s", atmosphere_id)
                return
            logger.error(
                "Generation failed for atmosphere %s", atmosphere_id, exc_info=exc
            )
            if not atmosphere.elements:
                storage.delete_atmosphere_audio(atmosphere_id)
            _fail(session, atmosphere, str(exc) or exc.__class__.__name__)
