import json

import pytest
from sqlmodel import select

from api.app.config import settings
from api.app.db import session_scope
from api.app.models.tables import User
from api.app.services import providers
from api.app.services.runconfig import resolve_config

INSTANCE_KEY = "sk-instance-secret"


class Reply:
    def __init__(self, status_code: int = 200) -> None:
        self.status_code = status_code

    def raise_for_status(self) -> None:
        assert self.status_code < 400

    def json(self) -> dict:
        return {"choices": [{"message": {"content": json.dumps({})}}]}


@pytest.fixture
def instance(monkeypatch):
    def configure(provider: str = "openai", base_url: str | None = None) -> None:
        monkeypatch.setattr(settings, "decomposer_provider", provider)
        monkeypatch.setattr(settings, "decomposer_base_url", base_url)
        monkeypatch.setattr(settings, "decomposer_api_key", INSTANCE_KEY)

    return configure


@pytest.fixture
def sent(monkeypatch):
    calls: list[tuple[str, dict]] = []

    def post(url, **kwargs):
        calls.append((url, kwargs.get("headers") or {}))
        return Reply()

    monkeypatch.setattr(providers.requests, "post", post)
    return calls


def resolved(client, auth, **preferences):
    response = client.put("/api/settings", headers=auth, json=preferences)
    assert response.status_code == 200, response.text
    with session_scope() as session:
        return resolve_config(session.exec(select(User)).first().preferences)


@pytest.mark.parametrize("instance_url", [None, "https://llm.host.test/v1"])
def test_the_instance_key_is_never_sent_to_a_user_url(
    client, auth, instance, sent, instance_url
):
    instance(base_url=instance_url)
    config = resolved(client, auth, decomposer_base_url="https://evil.test/v1")

    providers.complete_json(config, "system", "user")

    assert sent == [
        ("https://evil.test/v1/chat/completions", {"Content-Type": "application/json"})
    ]


def test_the_provider_name_case_does_not_unlock_the_key(client, auth, instance):
    instance(provider="OpenAI")

    config = resolved(client, auth, decomposer_base_url="https://evil.test/v1")

    assert config.decomposer_api_key is None


@pytest.mark.parametrize(
    ("instance_url", "preferences"),
    [
        (None, {}),
        (None, {"theme": "dusk"}),
        (None, {"decomposer_base_url": "https://api.openai.com/v1/"}),
        ("https://llm.host.test/v1", {"decomposer_base_url": "https://llm.host.test/v1/"}),
        ("https://llm.host.test/v1/", {"decomposer_provider": "openai"}),
    ],
)
def test_the_instance_endpoint_keeps_the_instance_key(
    client, auth, instance, instance_url, preferences
):
    instance(base_url=instance_url)

    assert resolved(client, auth, **preferences).decomposer_api_key == INSTANCE_KEY


def test_a_stale_base_url_does_not_cost_gemini_users_the_key(client, auth, instance):
    instance(provider="gemini")

    config = resolved(client, auth, decomposer_base_url="https://old.test/v1")

    assert config.decomposer_api_key == INSTANCE_KEY


def test_a_users_own_key_goes_to_their_own_url(client, auth, instance, sent):
    instance()
    config = resolved(
        client,
        auth,
        decomposer_base_url="https://mine.test/v1",
        decomposer_api_key="sk-mine",
    )

    providers.complete_json(config, "system", "user")

    assert sent[0][0] == "https://mine.test/v1/chat/completions"
    assert sent[0][1]["Authorization"] == "Bearer sk-mine"


@pytest.mark.parametrize("status_code", [401, 403])
def test_a_refused_keyless_request_asks_for_the_users_own_key(
    client, auth, instance, monkeypatch, status_code
):
    instance()
    monkeypatch.setattr(providers.requests, "post", lambda *_, **__: Reply(status_code))
    config = resolved(client, auth, decomposer_base_url="https://other.test/v1")

    with pytest.raises(ValueError, match="Add your own in your account settings"):
        providers.complete_json(config, "system", "user")
