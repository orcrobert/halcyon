from api.app.models.tables import Element


def can_reset(element: Element) -> bool:
    if element.status == "regenerating":
        return False
    return element.status != "failed" or bool(element.audio_path)


def reset_mix(element: Element) -> None:
    element.volume = element.original_volume
    element.pan = element.original_pan
    element.depth = element.original_depth
    element.eq_json = element.original_eq_json
    element.muted = None
