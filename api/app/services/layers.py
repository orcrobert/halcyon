import re

from sqlmodel import Session

from api.app.config import MAX_REVIEW_LAYERS
from api.app.models.tables import Atmosphere, Element, utcnow
from api.app.services import storage
from api.app.services.decomposer import DEFAULT_ROLE

MAX_LABEL_LENGTH = 80
PLACEHOLDER_WORDS = 4
NUMBERED_LABEL = re.compile(r"^(.*?) (\d+)$")


class LayerError(ValueError):
    pass


def unique_label(
    atmosphere: Atmosphere, label: str, element_id: int | None = None
) -> str:
    taken = {
        row.label.casefold() for row in atmosphere.elements if row.id != element_id
    }
    label = label.strip()[:MAX_LABEL_LENGTH].strip() or "Layer"
    if label.casefold() not in taken:
        return label
    numbered = NUMBERED_LABEL.match(label)
    stem = (
        numbered.group(1)
        if numbered and numbered.group(1).casefold() in taken
        else label
    )
    suffix = 2
    while f"{stem} {suffix}".casefold() in taken:
        suffix += 1
    return f"{stem} {suffix}"


def stored_spec(atmosphere: Atmosphere, label: str) -> dict:
    for element in (atmosphere.decomposed_json or {}).get("elements", []):
        if isinstance(element, dict) and element.get("label") == label:
            return {
                "role": element.get("role") or DEFAULT_ROLE,
                "frequency": element.get("frequency"),
            }
    return {"role": DEFAULT_ROLE, "frequency": None}


def lock_scene(session: Session, atmosphere: Atmosphere) -> None:
    atmosphere.updated_at = utcnow()
    session.add(atmosphere)
    session.flush()
    session.expire(atmosphere, ["elements", "decomposed_json"])


def remember_spec(atmosphere: Atmosphere, spec: dict) -> None:
    decomposed = atmosphere.decomposed_json or {}
    entry = {
        key: spec[key]
        for key in (
            "label",
            "type",
            "role",
            "frequency",
            "prompt",
            "playback",
            "clip_s",
            "interval_min_s",
            "interval_max_s",
        )
        if spec.get(key) is not None
    }
    others = [
        element
        for element in decomposed.get("elements", [])
        if not (
            isinstance(element, dict)
            and str(element.get("label", "")).casefold() == spec["label"].casefold()
        )
    ]
    atmosphere.decomposed_json = {**decomposed, "elements": [*others, entry]}


def pending_description(element: Element) -> str | None:
    if element.audio_path:
        return None
    return (element.source_json or {}).get("description")


def _placeholder_label(description: str) -> str:
    words = re.findall(r"[^\W_]+(?:['-][^\W_]+)*", description)
    label = " ".join(words[:PLACEHOLDER_WORDS])
    return label[:1].upper() + label[1:] if label else "New layer"


def _check_room(atmosphere: Atmosphere) -> None:
    if atmosphere.status != "ready":
        raise LayerError("Layers can only be added to a finished scene.")
    if len(atmosphere.elements) >= MAX_REVIEW_LAYERS:
        raise LayerError(
            f"A scene can have at most {MAX_REVIEW_LAYERS} layers. "
            "Delete one to make room."
        )


def _insert(session: Session, element: Element) -> None:
    session.add(element)
    session.flush()
    element.position = element.id


def add_layer(session: Session, atmosphere: Atmosphere, description: str) -> Element:
    lock_scene(session, atmosphere)
    _check_room(atmosphere)
    element = Element(
        atmosphere_id=atmosphere.id,
        position=-1,
        label=unique_label(atmosphere, _placeholder_label(description)),
        type="sound",
        prompt=description,
        audio_path="",
        status="regenerating",
        source_json={"description": description},
        tuning_hz=atmosphere.elements[0].tuning_hz if atmosphere.elements else 440.0,
    )
    _insert(session, element)
    session.commit()
    session.refresh(element)
    return element


def _free_phase(used: list[float]) -> float:
    points = sorted(set(used))
    if not points:
        return 0.0
    gaps = [
        ((following - point) % 1.0 or 1.0, point)
        for point, following in zip(points, points[1:] + points[:1])
    ]
    width, start = max(gaps, key=lambda gap: (gap[0], -gap[1]))
    return (start + width / 2) % 1.0


def _twins(atmosphere: Atmosphere, source: Element) -> list[float]:
    return [
        row.loop_phase or 0.0
        for row in atmosphere.elements
        if (row.prompt, row.type, row.duration_s)
        == (source.prompt, source.type, source.duration_s)
    ]


def _copy_audio(source: Element, element: Element) -> None:
    def copy(relative: str, take: int = 0) -> str:
        path = storage.resolve_audio(relative)
        if not path.is_file():
            raise LayerError("This layer's audio is missing, so it cannot be copied.")
        return storage.write_element_audio(
            element.atmosphere_id,
            element.position,
            element.label,
            path.read_bytes(),
            take,
        )

    element.audio_path = copy(source.audio_path)
    takes = [
        {**take, "path": copy(take.get("path", ""), number)}
        for number, take in enumerate(source.takes_json or [], start=1)
    ]
    element.takes_json = takes or None


def duplicate_layer(session: Session, source: Element) -> Element:
    atmosphere = source.atmosphere
    lock_scene(session, atmosphere)
    session.refresh(source)
    if source.status == "regenerating" or not source.audio_path:
        raise LayerError("This layer has no finished audio to copy yet.")
    _check_room(atmosphere)

    copied = source.model_dump(
        exclude={"id", "position", "label", "audio_path", "takes_json"}
    )
    element = Element(
        **{
            **copied,
            "position": -1,
            "label": unique_label(atmosphere, source.label),
            "audio_path": "",
            "status": "ready",
            "error": None,
            "version": 1,
            "loop_phase": _free_phase(_twins(atmosphere, source)),
        }
    )
    spec = stored_spec(atmosphere, source.label)
    _insert(session, element)
    try:
        _copy_audio(source, element)
        remember_spec(
            atmosphere,
            {
                **spec,
                "label": element.label,
                "type": element.type,
                "prompt": element.prompt,
                "playback": element.playback,
                "clip_s": element.clip_s,
                "interval_min_s": element.interval_min_s,
                "interval_max_s": element.interval_max_s,
            },
        )
        session.commit()
    except Exception:
        storage.delete_position_audio(element.atmosphere_id, element.position)
        session.rollback()
        raise
    session.refresh(element)
    return element
