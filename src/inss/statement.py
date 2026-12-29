"""Official HISCRE PDF download with automatic reCAPTCHA challenge solving."""
import base64
import hashlib
import json
import re
import time
from pathlib import Path
from urllib.parse import quote

import requests

from captcha.recaptcha import RecaptchaError
from captcha.recaptcha import challenge_token as solve_challenge
from inss.session import API

TIMEOUT = 30
CAPTCHA_MODES = {"desafio": "", "invisivel": "/captcha-silencioso"}
STATEMENT_FILENAME = "extrato-meu-inss.pdf"


def pdf_content(response):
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


def captcha_required(response) -> bool:
    try:
        body = json.loads(response.content.decode("utf-8", "replace"))
    except (ValueError, AttributeError):
        return False
    if not isinstance(body, dict):
        return False
    message = str(body.get("mensagem") or body.get("message") or "").lower()
    return bool(body.get("captcha")) or "robô" in message or "robo" in message


def statement_url(cpf: str, window, captcha_token: str = "",
                  captcha_mode: str = "desafio") -> str:
    first, last = window
    url = f"{API}/hiscreServices/historicocreditosPdf/{cpf.lstrip('0')}/{first}/{last}"
    if not captcha_token:
        return url
    if captcha_mode not in CAPTCHA_MODES:
        raise ValueError("invalid captcha mode")
    suffix = CAPTCHA_MODES[captcha_mode]
    return f"{url}{suffix}?captcha={quote(captcha_token, safe='')}"


def fetch_statement(headers, cpf: str, window, captcha_token: str = "",
                    captcha_mode: str = "desafio"):
    result = {"window": f"{window[0]}/{window[1]}", "http_status": None}
    url = statement_url(cpf, window, captcha_token, captcha_mode)
    try:
        response = requests.get(url, headers=headers, timeout=TIMEOUT, allow_redirects=False)
        result["http_status"] = response.status_code
        content = pdf_content(response) if response.status_code == 200 else None
        if content is None:
            if response.status_code == 404:
                result["error"] = "documento_indisponivel"
            elif response.status_code == 200 and captcha_required(response):
                result["error"] = "captcha_required"
            else:
                result["error"] = "resposta_sem_pdf"
        return result, content
    except requests.RequestException:
        result["error"] = "falha_de_rede"
        return result, None


def download_statement(headers, cpf: str, window, output_dir,
                       api_key: str, *, deadline_s: float = 110) -> dict:
    result = {"window": f"{window[0]}/{window[1]}", "http_status": None, "file": None}
    started = time.monotonic()
    try:
        token = solve_challenge(api_key, deadline_s=deadline_s)
    except RecaptchaError as error:
        result["error"] = ("solver_provider_error"
                         if error.code.startswith("solver_provider_error") else "captcha_unsolved")
        result["captcha_error"] = error.code
        return result
    except Exception:
        result["error"] = "captcha_unsolved"
        return result
    finally:
        result["solver_ms"] = round((time.monotonic() - started) * 1000)
    if not isinstance(token, str) or not token:
        result["error"] = "captcha_unsolved"
        return result
    info, content = fetch_statement(headers, cpf, window, token, "desafio")
    result.update(info)
    if content:
        try:
            output_dir = Path(output_dir)
            output_dir.mkdir(parents=True, exist_ok=True)
            path = output_dir / STATEMENT_FILENAME
            path.write_bytes(content)
            path.chmod(0o600)
            result.update(file=STATEMENT_FILENAME, bytes=len(content),
                          sha256=hashlib.sha256(content).hexdigest())
        except OSError:
            result.update(file=None, error="local_io_error")
    return result
