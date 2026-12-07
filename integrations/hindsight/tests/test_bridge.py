"""Unit tests for the Kulo Hub loopback LLM bridge provider."""
from __future__ import annotations

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
import json, os
from pathlib import Path
from threading import Thread
from pydantic import BaseModel
import pytest

from hindsight_api.engine.llm_interface import (
    LLMToolChoice, OutputTooLongError, ProviderAuthError, ProviderContentPolicyError,
)
from hindsight_api.engine.llm_wrapper import LLMProvider
from kulo_hindsight.bridge import BRIDGE_OWNER, KuloBridgeLLM, load_bridge_config


class SampleFacts(BaseModel):
    facts: list[str]


def _write_bridge(file: Path, url: str, token: str) -> None:
    file.write_text(json.dumps({"owner": BRIDGE_OWNER, "url": url, "token": token}), encoding="utf-8")
    os.chmod(file, 0o600)


@contextmanager
def _bridge_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, responder, token: str):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_a): return
        def do_POST(self):
            raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            status, body = responder(self.headers.get("Authorization"), json.loads(raw) if raw else {})
            enc = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(enc)))
            self.end_headers()
            self.wfile.write(enc)

    server = HTTPServer(("127.0.0.1", 0), Handler)
    Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}/api/internal/memory-llm/call"
    bridge_file = tmp_path / "memory-llm-bridge.json"
    _write_bridge(bridge_file, url, token)
    monkeypatch.setenv("KULO_HINDSIGHT_MODEL_PROVIDER_ID", "api-vertex")
    monkeypatch.setenv("KULO_HINDSIGHT_BRIDGE_FILE", str(bridge_file))
    try:
        yield url, bridge_file
    finally:
        server.shutdown()


def test_load_bridge_config_enforces_private_loopback_contract(tmp_path: Path):
    file = tmp_path / "memory-llm-bridge.json"
    url = "http://127.0.0.1:4100/api/internal/memory-llm/call"
    _write_bridge(file, url, "secret-token-123")
    assert load_bridge_config(file)[:2] == (url, "secret-token-123")
    os.chmod(file, 0o644)
    with pytest.raises(ValueError, match="private regular file"):
        load_bridge_config(file)
    os.chmod(file, 0o600)
    link = tmp_path / "link.json"
    link.symlink_to(file)
    with pytest.raises(ValueError, match="private regular file"):
        load_bridge_config(link)
    _write_bridge(file, "http://example.com:4100/api/internal/memory-llm/call", "secret-token-123")
    with pytest.raises(ValueError, match="loopback"):
        load_bridge_config(file)


@pytest.mark.asyncio
async def test_kulo_bridge_llm_loads_via_hindsight_wrapper_and_supports_structured_and_tools(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
):
    received, state = [], {"token": "bridge-token-v1"}

    def respond(auth_header, payload):
        if auth_header != f"Bearer {state['token']}":
            return 401, {"error": {"code": "bridge_unauthorized", "message": "stale token", "retryable": False}}
        received.append(payload)
        schema = (payload.get("responseSchema") or {}).get("name")
        texts = {"SampleFacts": '<think>drafting</think>```json\n{"facts": ["uses vertex"]}\n```', "lookup": '{"query": "vertex"}'}
        usage = {"inputTokens": 11, "outputTokens": 7, "cachedTokens": 2, "totalTokens": 18}
        return 200, {"text": texts.get(schema, "OK"), "stopReason": "stop", "usage": usage}

    with _bridge_env(tmp_path, monkeypatch, respond, state["token"]) as (url, bridge_file):
        llm = LLMProvider(provider="kulo_hindsight.bridge:KuloBridgeLLM", api_key="", base_url="", model="gemini-3.8-flash")
        assert isinstance(llm._provider_impl, KuloBridgeLLM)
        await llm.verify_connection()
        structured = await llm.call(
            messages=[{"role": "user", "content": "Extract facts"}], response_format=SampleFacts, scope="retain",
        )
        assert isinstance(structured.content, SampleFacts) and structured.content.facts == ["uses vertex"]
        assert (structured.usage.input_tokens, structured.usage.output_tokens) == (11, 7)
        tool = {"type": "function", "function": {
            "name": "lookup", "description": "Search",
            "parameters": {"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"]},
        }}
        turn = await llm.call_with_tools(
            messages=[{"role": "user", "content": "Search memory"}],
            tools=[tool], tool_choice=LLMToolChoice.named("lookup"),
        )
        assert len(turn.tool_calls) == 1
        assert turn.tool_calls[0].name == "lookup" and turn.tool_calls[0].arguments == {"query": "vertex"}
        assert (received[0]["providerId"], received[0]["modelId"]) == ("api-vertex", "gemini-3.8-flash")
        state["token"] = "bridge-token-v2"
        _write_bridge(bridge_file, url, state["token"])
        assert (await llm.call(messages=[{"role": "user", "content": "ping"}])).content == "OK"
        await llm.cleanup()


@pytest.mark.asyncio
async def test_kulo_bridge_llm_decodes_stringified_structured_fields(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
):
    def respond(_auth_header, _payload):
        return 200, {
            "text": json.dumps({"facts": '["decoded from string"]'}),
            "stopReason": "stop",
            "usage": {"inputTokens": 5, "outputTokens": 4, "totalTokens": 9},
        }

    with _bridge_env(tmp_path, monkeypatch, respond, "token-stringified"):
        provider = KuloBridgeLLM("kulo_hindsight.bridge:KuloBridgeLLM", "", "", "claude-haiku-5-5")
        try:
            res = await provider.call(messages=[{"role": "user", "content": "Extract"}], response_format=SampleFacts, max_retries=0)
            assert isinstance(res.content, SampleFacts) and res.content.facts == ["decoded from string"]
        finally:
            await provider.cleanup()


@pytest.mark.asyncio
@pytest.mark.parametrize("status,body,exc_type", [
    (200, {"text": "partial", "stopReason": "length", "usage": {}}, OutputTooLongError),
    (403, {"error": {"code": "auth", "message": "Invalid upstream key", "retryable": False}}, ProviderAuthError),
    (400, {"error": {"code": "content_policy", "message": "Blocked", "retryable": False}}, ProviderContentPolicyError),
])
async def test_kulo_bridge_llm_maps_structured_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, status, body, exc_type,
):
    with _bridge_env(tmp_path, monkeypatch, lambda _a, _p: (status, body), "token-error-test"):
        provider = KuloBridgeLLM("kulo_hindsight.bridge:KuloBridgeLLM", "", "", "gemini-3.8-flash")
        try:
            with pytest.raises(exc_type):
                await provider.call(messages=[{"role": "user", "content": "hi"}], max_retries=0)
        finally:
            await provider.cleanup()
