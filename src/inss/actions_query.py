"""Meu INSS queries run inside the Actions worker right after login.

Returns one JSON-serializable result with the PDFs inlined as base64, so the runner can seal it
and POST it straight to the caller (n8n) instead of exporting API tokens through an artifact.
Every component fails independently; ``errors`` lists what is missing and ``complete`` is False then.
"""
import base64
import hashlib
from concurrent.futures import ThreadPoolExecutor
import json
import re
import tempfile
from pathlib import Path
from urllib.parse import quote

import requests

from inss.medical import download_medical_report, list_medical_reports
from inss.session import API, concession_letters, credit_windows, extract, session_benefits

TIMEOUT = 30


def _pdf(response):
    """The PDF endpoints return raw PDF bytes or a JSON/string envelope with base64."""
    raw = response.content
    if raw[:5] == b"%PDF-":
        return raw
    try:
        body = json.loads(raw)
    except ValueError:
        body = raw.decode("utf-8", "replace")
    if isinstance(body, dict):
        body = body.get("pdf") or body.get("arquivo") or body.get("conteudo")
    if isinstance(body, str):
        body = re.sub(r"^data:application/pdf;base64,", "", body.strip())
        if body.startswith("JVBER"):
            try:
                return base64.b64decode(body)
            except ValueError:
                return None
    return None


def _document(kind, filename, content, **extra):
    return {"kind": kind, "filename": filename, "bytes": len(content),
            "sha256": hashlib.sha256(content).hexdigest(),
            "base64": base64.b64encode(content).decode(), **extra}


CAPTCHA_MODES = {"desafio": "", "invisivel": "/captcha-silencioso"}


def _captcha_options(options):
    token = options.get("captcha_token") or ""
    if not isinstance(token, str) or len(token) > 8192 or any(ord(char) < 33 for char in token):
        raise ValueError("invalid captcha token")
    mode = options.get("captcha_mode") or "desafio"
    if mode not in CAPTCHA_MODES:
        raise ValueError("invalid captcha mode")
    return token, mode


def _statement_url(cpf, window, captcha_token="", captcha_mode="desafio"):
    first, last = window
    url = f"{API}/hiscreServices/historicocreditosPdf/{cpf.lstrip('0')}/{first}/{last}"
    if not captcha_token:
        return url
    if captcha_mode not in CAPTCHA_MODES:
        raise ValueError("invalid captcha mode")
    suffix = CAPTCHA_MODES[captcha_mode]
    return f"{url}{suffix}?captcha={quote(captcha_token, safe='')}"


def _captcha_required(response):
    try:
        body = json.loads(response.content.decode("utf-8", "replace"))
    except (ValueError, AttributeError):
        return False
    if not isinstance(body, dict):
        return False
    message = str(body.get("mensagem") or body.get("message") or "").lower()
    return bool(body.get("captcha")) or "robô" in message or "robo" in message


def _statement(headers, cpf, window, captcha_token="", captcha_mode="desafio"):
    result = {"window": f"{window[0]}/{window[1]}", "http_status": None}
    url = _statement_url(cpf, window, captcha_token, captcha_mode)
    try:
        response = requests.get(url, headers=headers, timeout=TIMEOUT, allow_redirects=False)
        result["http_status"] = response.status_code
        content = _pdf(response) if response.status_code == 200 else None
        if content is None:
            if response.status_code == 404:
                result["error"] = "documento_indisponivel"
            elif response.status_code == 200 and _captcha_required(response):
                result["error"] = "captcha_required"
            else:
                result["error"] = "resposta_sem_pdf"
        return result, content
    except requests.RequestException:
        result["error"] = "falha_de_rede"
        return result, None


def _protocol(headers, number):
    result = {"protocol": number, "http_status": None, "found": False}
    try:
        response = requests.get(f"{API}/SagService/tarefa/{number}", params={"nome": ""},
                                headers=headers, timeout=TIMEOUT, allow_redirects=False)
        result["http_status"] = response.status_code
        if response.status_code == 200:
            data = response.json()
            found = re.sub(r"\D", "", str(data.get("numeroProtocolo") or data.get("protocolo") or ""))
            if found == number:
                service = data.get("servico")
                result.update(found=True, status=data.get("status") or data.get("situacao"),
                              service=(service or {}).get("nome") if isinstance(service, dict) else data.get("nomeServico"),
                              updated_at=data.get("dataUltimaAtualizacao") or data.get("dataAtualizacao"))
    except (requests.RequestException, ValueError, AttributeError):
        result["error"] = "consulta_falhou"
    return result


def run(session, cpf, options):
    years = int(options.get("years", 5))
    captcha_token, captcha_mode = _captcha_options(options)
    protocol = str(options.get("protocol") or "")
    auth = session.headers["Authorization"].removeprefix("Bearer ")
    mi = session.headers["miToken"]
    headers = dict(session.headers)
    windows = credit_windows(years=years)
    out = {"benefits": [], "history": None, "statement": None, "concession_letters": [],
           "medical_reports": [], "protocol": None, "documents": [], "errors": []}
    try:
        out["benefits"] = session_benefits(mi)
    except ValueError:
        out["errors"].append({"component": "benefits", "code": "invalid_benefit_list"})

    with tempfile.TemporaryDirectory(prefix="inss-docs-") as temporary, \
            ThreadPoolExecutor(max_workers=5) as pool:
        folder = Path(temporary)
        history = pool.submit(extract, cpf, auth, mi, windows, session=session, include_userinfo=False)
        statement = pool.submit(_statement, headers, cpf, windows[0], captcha_token, captcha_mode)
        letters = pool.submit(concession_letters, auth, mi, folder, session=session)
        medical = []
        if options.get("medical_reports"):
            try:
                eligible = [report["benefit_number"] for report in list_medical_reports(mi)]
            except ValueError:
                eligible = []
            medical = [pool.submit(download_medical_report, auth, mi, nb, folder, session=session)
                       for nb in eligible]
        status = pool.submit(_protocol, headers, protocol) if protocol else None

        data = history.result()
        out["history"] = {"windows": data["windows"], "credits": data["creditos"],
                          "benefits_in_history": data["beneficios"], "n_unique_credits": data["n_unique_credits"]}
        for window in data["windows"]:
            if window.get("error"):
                out["errors"].append({"component": "history", "window": window["window"], "code": window["error"]})

        info, content = statement.result()
        out["statement"] = info
        if content:
            out["documents"].append(_document("extrato", "extrato-meu-inss.pdf", content))
        else:
            out["errors"].append({"component": "statement", "code": info.get("error")})

        try:
            letter_results = letters.result()
        except ValueError:
            letter_results = []
            out["errors"].append({"component": "concession_letters", "code": "benefit_outside_session"})
        for letter in letter_results:
            out["concession_letters"].append(letter)
            if letter.get("file"):
                path = folder / letter["file"]
                out["documents"].append(_document("carta", letter["file"], path.read_bytes(),
                                                  benefit_number=letter["benefit_number"]))
                if letter.get('parse_error') or not letter.get('parsed'):
                    out['errors'].append({'component': 'concession_letter_text',
                                          'benefit_number': letter['benefit_number'], 'code': 'text_extraction_failed'})
            else:
                out["errors"].append({"component": "concession_letters", "benefit_number": letter["benefit_number"],
                                      "code": "documento_indisponivel"})

        for job in medical:
            report = job.result()
            out["medical_reports"].append(report)
            if report.get("file"):
                path = folder / report["file"]
                out["documents"].append(_document("laudo", report["file"], path.read_bytes(),
                                                  benefit_number=report["benefit_number"]))
            else:
                out["errors"].append({"component": "medical_reports", "benefit_number": report["benefit_number"],
                                      "code": "documento_indisponivel"})

        if status is not None:
            out["protocol"] = status.result()
            if not out["protocol"]["found"]:
                out["errors"].append({"component": "protocol", "code": "protocolo_nao_encontrado"})

    out["complete"] = not out["errors"]
    return out
