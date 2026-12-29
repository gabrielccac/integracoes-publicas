import json
import sys
from unittest.mock import MagicMock, Mock

import pytest
import requests
from test_dataprev_client import (
    CPF,
    IDENTIFICADOR,
    NUMERO_FAMILIAR,
    PDF,
    FakeResponse,
    FakeSession,
    envelope,
    jwt,
    profile_body,
)
from test_hosted import bundle

from comprasnet import workflow
from dataprev.client import COMPROVANTE, CONSULTA_COMPLETA, PERFIS, TOKEN, DataprevClient, ServiceError
from dataprev.query import collect
from inss import api_client


def document_client():
    params = {"cpf": CPF, "numero_familiar": NUMERO_FAMILIAR, "identificador": IDENTIFICADOR}
    return DataprevClient(jwt(), session=FakeSession({
        TOKEN: FakeResponse(200, int(CPF)),
        PERFIS.format(**params): FakeResponse(200, profile_body()),
        COMPROVANTE.format(**params): FakeResponse(200, envelope()),
        CONSULTA_COMPLETA.format(**params): FakeResponse(200, envelope()),
    }), min_interval=0)


@pytest.mark.parametrize(("selection", "count"), [("all", 2), ("comprovante", 1), ("consulta", 1)])
def test_collection_validates_once_per_operation(tmp_path, selection, count):
    client = document_client()
    receipt = collect(client, tmp_path, selection)
    assert receipt["success"]
    assert CPF not in json.dumps(receipt)
    assert [p.read_bytes() for p in tmp_path.glob("*.pdf")] == [PDF] * count
    paths = [call["path"] for call in client.session.requests]
    assert paths.count(TOKEN) == 1
    assert len(paths) == count + 2
    client.session.routes[TOKEN] = FakeResponse(200, "0" * 11)
    with pytest.raises(ServiceError, match="identity_mismatch"):
        collect(client, tmp_path, selection)
    assert len(client.session.requests) == len(paths) + 1


def test_comprasnet_reaps_partial_startup(monkeypatch, tmp_path):
    manager = Mock(procs=[])
    manager.start.side_effect = RuntimeError("startup failed")
    monkeypatch.setattr(workflow.os, "umask", lambda _: None)
    monkeypatch.setattr(workflow, "ManagedBrowser", lambda **options: manager)
    monkeypatch.setattr(workflow, "load_dotenv", lambda: None)
    monkeypatch.setenv("COMPRASNET_PASSWORD", "fixture")
    monkeypatch.setenv("OPENROUTER_API_KEY", "fixture")
    monkeypatch.setattr(sys, "argv", ["comprasnet-login", "--cpf", CPF, "--out", str(tmp_path)])
    with pytest.raises(RuntimeError, match="startup failed"):
        workflow.main()
    manager.stop.assert_called_once()
    manager.start.assert_called_once_with(wait_ready=True)


@pytest.mark.parametrize(("kind", "limit"), [("pdf", 8_000_000), ("json", 2_000_000)])
def test_api_client_accepts_split_content_only_up_to_its_limit(monkeypatch, kind, limit):
    response = MagicMock(status_code=200)
    response.__enter__.return_value = response
    monkeypatch.setattr(requests.Session, "get", lambda *args, **kwargs: response)
    if kind == "pdf":
        path = "/calculoBeneficioServices/concalPdf/123"
        body = b"%PDF-" + b"x" * (limit - 5)
    else:
        path = "/usuarioservices/info/{cpf}"
        body = b'{"ok":true}'.ljust(limit)
    response.iter_content.return_value = [body[:2], body[2:]]
    result = api_client.fetch(bundle(), path, {})
    if kind == "pdf":
        assert result["body"] == body
    else:
        assert result["data"] == {"ok": True}
    response.iter_content.return_value = [body, b"x"]
    with pytest.raises(api_client.ApiError, match="upstream_response_limit"):
        api_client.fetch(bundle(), path, {})
    assert response.__exit__.call_count == 2
