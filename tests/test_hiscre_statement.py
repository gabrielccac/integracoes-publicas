import base64
import hashlib
import io
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest
import requests
from PIL import Image

from captcha import recaptcha
from inss import query, statement

PDF = b"%PDF-1.5 fixture %%EOF"


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    def denied(*args, **kwargs):
        pytest.fail("HISCRE statement tests cannot access the network")
    monkeypatch.setattr(requests.sessions.Session, "request", denied)


def jwt(**claims):
    return "header." + base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=") + ".signature"


@pytest.fixture
def login(monkeypatch):
    def authenticated(client, *args, receipt, **kwargs):
        client.headers.update(Authorization="Bearer " + jwt(sub="12345678901"),
            miToken=jwt(nbs=["1234567890"], nbsJson={"listaBeneficios": []}))
        receipt.update(success=True, code="ok", elapsed_ms=10,
                       authenticated_endpoint_http_status=200)
    mocked = Mock(side_effect=authenticated)
    monkeypatch.setattr(query, "login", mocked)
    return mocked


def test_parse_picks_accepts_valid_array_and_ignores_out_of_range():
    assert recaptcha.parse_picks("ok [2, 7, 2, 9, 0]", 9) == [2, 7, 9]
    assert recaptcha.parse_picks("[]", 9) == []
    with pytest.raises(recaptcha.RecaptchaError):
        recaptcha.parse_picks("no array", 9)


class FakeResponse:
    def __init__(self, payload):
        self.payload = payload
        self.closed = False

    def raise_for_status(self):
        return None

    def json(self):
        return self.payload

    def close(self):
        self.closed = True


def test_recaptcha_model_retries_empty_content_with_larger_budget():
    calls = []

    class Session:
        def post(self, url, **kwargs):
            calls.append(kwargs["json"])
            if len(calls) == 1:
                return FakeResponse({"choices": [{"message": {"content": None},
                                                   "finish_reason": "length"}]})
            return FakeResponse({"choices": [{"message": {"content": "[2, 7]"}}]})

    picks = recaptcha._ask_tiles("key", "instruction", 9, b"sheet", Session())
    assert picks == [2, 7]
    assert len(calls) == 2
    assert calls[0]["max_tokens"] == 1024
    assert calls[0]["model"] == recaptcha.MODEL


def test_recaptcha_model_falls_back_after_empty_content():
    calls = []

    class Session:
        def post(self, url, **kwargs):
            calls.append(kwargs["json"])
            if len(calls) < 3:
                return FakeResponse({"choices": [{"message": {"content": ""},
                                                   "finish_reason": "length"}]})
            return FakeResponse({"choices": [{"message": {"content": "[1]"}}]})

    picks = recaptcha._ask_tiles("key", "instruction", 9, b"sheet", Session())
    assert picks == [1]
    assert [call["model"] for call in calls] == [
        recaptcha.MODEL, recaptcha.MODEL, recaptcha.FALLBACK_MODEL]


def test_recaptcha_sheet_uses_iframe_screenshot_and_scale():
    raw = io.BytesIO()
    Image.new("RGB", (800, 1164), "white").save(raw, format="PNG")
    rects = [[5 + (index % 3) * 130, 125 + (index // 3) * 130, 130, 130]
             for index in range(9)]
    sheet = recaptcha._build_sheet(
        raw.getvalue(), {"x": 0, "y": 0, "width": 400, "height": 582}, rects, 9)
    assert Image.open(io.BytesIO(sheet)).size == (600, 600)


def test_recaptcha_sheet_rejects_tile_outside_iframe():
    raw = io.BytesIO()
    Image.new("RGB", (400, 582), "white").save(raw, format="PNG")
    rects = [[500, 125, 130, 130]] + [[5, 125, 130, 130]] * 8
    with pytest.raises(RuntimeError, match="tile_crop_invalid"):
        recaptcha._build_sheet(
            raw.getvalue(), {"x": 0, "y": 0, "width": 400, "height": 582}, rects, 9)


def test_download_statement_saves_pdf_without_exposing_token(monkeypatch, tmp_path):
    seen = {}
    monkeypatch.setattr(statement, "solve_challenge", lambda api_key, **kw: "secret-token")

    def get(url, **kwargs):
        seen["url"] = url
        return SimpleNamespace(status_code=200, content=PDF)

    monkeypatch.setattr(statement.requests, "get", get)
    result = statement.download_statement(
        {"Authorization": "Bearer fixture"}, "00012345678",
        ("01-01-2026", "31-12-2026"), tmp_path, "fixture-key")
    path = tmp_path / statement.STATEMENT_FILENAME
    assert path.read_bytes() == PDF
    assert result["file"] == statement.STATEMENT_FILENAME
    assert result["bytes"] == len(PDF)
    assert result["sha256"] == hashlib.sha256(PDF).hexdigest()
    assert seen["url"].endswith("/12345678/01-01-2026/31-12-2026?captcha=secret-token")
    assert "/captcha-silencioso" not in seen["url"]
    assert "secret-token" not in json.dumps(result)
    assert "solver_ms" in result


def test_download_statement_reports_solver_failure_without_calling_api(monkeypatch, tmp_path):
    def fail(api_key, **kw):
        raise recaptcha.RecaptchaError("solver_provider_error")

    monkeypatch.setattr(statement, "solve_challenge", fail)
    getter = Mock()
    monkeypatch.setattr(statement.requests, "get", getter)
    result = statement.download_statement({}, "12345678901",
        ("01-01-2026", "31-12-2026"), tmp_path, "fixture-key")
    assert result["error"] == "solver_provider_error"
    assert result["file"] is None
    getter.assert_not_called()


def test_download_statement_reports_captcha_required(monkeypatch, tmp_path):
    body = json.dumps({"mensagem": "Confirme que você não é um robô."}).encode()
    monkeypatch.setattr(statement, "solve_challenge", lambda api_key, **kw: "token")
    monkeypatch.setattr(statement.requests, "get",
                        lambda *a, **k: SimpleNamespace(status_code=200, content=body))
    result = statement.download_statement({}, "12345678901",
        ("01-01-2026", "31-12-2026"), tmp_path, "fixture-key")
    assert result["error"] == "captcha_required"
    assert result["file"] is None


def test_query_include_statement_saves_pdf_and_keeps_token_out(monkeypatch, tmp_path, login):
    monkeypatch.setattr(query, "extract", Mock(return_value={
        "windows": [], "creditos": [], "beneficios": [], "n_unique_credits": 0}))

    def download(headers, cpf, window, output_dir, api_key):
        path = output_dir / statement.STATEMENT_FILENAME
        path.write_bytes(PDF)
        return {"window": f"{window[0]}/{window[1]}", "http_status": 200,
                "file": statement.STATEMENT_FILENAME, "bytes": len(PDF),
                "sha256": hashlib.sha256(PDF).hexdigest()}

    mocked = Mock(side_effect=download)
    monkeypatch.setattr(query, "download_statement", mocked)
    data = query.query("12345678901", "fixture-secret", "fixture-key", tmp_path,
                       include_payments=False, include_statement=True)
    mocked.assert_called_once()
    assert data["statement_requested"] is True
    assert data["statement"]["file"] == statement.STATEMENT_FILENAME
    assert data["complete"] and not data["partial"]
    assert (tmp_path / statement.STATEMENT_FILENAME).read_bytes() == PDF
    assert "fixture-secret" not in json.dumps(data)
    assert "fixture-key" not in json.dumps(data)


def test_query_statement_failure_is_partial_and_keeps_payments(monkeypatch, tmp_path, login):
    monkeypatch.setattr(query, "extract", Mock(return_value={
        "windows": [{"window": "fixture", "status": 200}],
        "creditos": [{"idCredito": 1}]}))
    monkeypatch.setattr(query, "download_statement", Mock(return_value={
        "window": "01-01-2026/31-12-2026", "http_status": None, "file": None,
        "error": "captcha_unsolved"}))
    data = query.query("12345678901", "fixture-secret", "fixture-key", tmp_path,
                       include_statement=True)
    assert data["partial"] and not data["complete"]
    assert data["creditos"] == [{"idCredito": 1}]
    assert data["errors"] == [{"component": "statement", "code": "captcha_unsolved"}]


def test_cli_passes_include_statement(monkeypatch, tmp_path):
    monkeypatch.setattr(query.sys, "argv", ["inss-query", "--out", str(tmp_path),
        "--env-file", str(tmp_path / "missing.env"), "--credentials-stdin", "--include-statement"])
    monkeypatch.setattr(query.sys, "stdin", io.StringIO(json.dumps({
        "cpf": "12345678901", "password": "fixture-secret"})))

    def run(*args, receipt, **kwargs):
        assert kwargs["include_statement"] is True
        receipt.update(success=True, code="ok")
        return {"complete": True}

    monkeypatch.setattr(query, "query", Mock(side_effect=run))
    assert query.main() == 0


def test_mcp_forwards_statement_flag_and_persists_pdf(tmp_path):
    from inss.mcp_server import get_inss_payments

    def fake_run(command, **kwargs):
        assert "--include-statement" in command
        out_path = Path(command[command.index("--out") + 1])
        out_path.mkdir()
        (out_path / statement.STATEMENT_FILENAME).write_bytes(PDF)
        (out_path / "query.json").write_text(json.dumps({
            "userinfo_status": 200, "creditos": [], "windows": [],
            "statement_requested": True,
            "statement": {"window": "01-01-2026/31-12-2026", "http_status": 200,
                          "file": statement.STATEMENT_FILENAME},
        }))
        return SimpleNamespace(returncode=0)

    with patch("inss.mcp_server.DOCUMENTS_DIR", tmp_path), \
         patch("inss.mcp_server.subprocess.run", side_effect=fake_run):
        result = get_inss_payments("12345678901", "secret", include_statement=True)
    saved = result["statement"]
    assert Path(saved["file_path"]).is_file()
    assert "file" not in saved
