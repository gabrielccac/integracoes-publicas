"""Gov.br session leg: authorize -> CPF submit -> password submit -> token harvest.
Pure CDP-page automation (caller owns browser/page). No secrets on disk.
"""
import base64
import json
import random
import re
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit

import requests
from auth.browser_login import (
    LOGIN_ERRORS as LOGIN_ERRORS,
    LoginError as LoginError,
    human_type as human_type,
    login_failure as login_failure,
    submit_cpf as _submit_cpf,
    submit_password as _submit_password,
)

from inss.concession import parse_concession_pdf

AUTHZ = ("https://sso.acesso.gov.br/authorize?response_type=code"
         "&client_id=autorizar.meu.inss.gov.br"
         "&scope=openid+email+profile+govbr_confiabilidades_idtoken"
         "+poav1_createPoaAccessHistory_agent"
         "+poav1_retrievePowersOfAttorneyByAgentAccountIdAndGrantorAccountIdAndClientIdAndIsActive_agent"
         "&redirect_uri=https%3A%2F%2Fmeu.inss.gov.br%2F"
         "&nonce={nonce}&state={state}")
UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) "
      "Chrome/146.0.0.0 Safari/537.36")
API = "https://vip-pmeuinss-api.inss.gov.br/apis"


def token_claims(token):
    """Read claims from the current session; this does not verify a JWT signature."""
    payload = token.split(".")[1]
    return json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))


def session_benefits(mi):
    claims = token_claims(mi)
    benefits = claims.get("nbsJson")
    if isinstance(benefits, str):
        benefits = json.loads(benefits)
    if not isinstance(benefits, dict) or not isinstance(benefits.get("listaBeneficios"), list):
        raise ValueError("Session benefit list unavailable")
    allowed = claims.get("nbs", [])
    if not isinstance(allowed, list):
        raise ValueError("Invalid session benefit list")
    allowed = set(map(str, allowed))
    result = {}
    for benefit in benefits["listaBeneficios"]:
        if not isinstance(benefit, dict):
            raise ValueError("Invalid session benefit")
        nb = str(benefit.get("numero", ""))
        if not re.fullmatch(r"[0-9]{1,15}", nb) or nb not in allowed:
            raise ValueError("Benefit outside current session")
        result[nb] = {
            "benefit_number": nb,
            "benefit_name": benefit.get("descricaoEspecie") or benefit.get("especie"),
            "benefit_type_code": benefit.get("codigoEspecie"),
            "benefit_status": benefit.get("situacao"),
            "benefit_start_date": benefit.get("dataInicioBeneficio"),
            "decision_date": benefit.get("dataDespachoBeneficio"),
            "denial_date": benefit.get("dataProcessoIndeferimento"),
        }
    return list(result.values())


def token_validity(auth, mi, now=None):
    now = int(time.time()) if now is None else now
    result = {"checked_at": datetime.fromtimestamp(now, timezone.utc).isoformat()}
    for name, token in (("authorization", auth), ("mi_token", mi)):
        claims = token_claims(token)
        issued, expires = claims.get("iat"), claims.get("exp")
        result[name] = {
            "issued_at": datetime.fromtimestamp(issued, timezone.utc).isoformat() if issued else None,
            "expires_at": datetime.fromtimestamp(expires, timezone.utc).isoformat() if expires else None,
            "declared_lifetime_seconds": expires - issued if expires and issued else None,
            "remaining_seconds": max(0, expires - now) if expires else None,
        }
    remaining = [v["remaining_seconds"] for v in (result["authorization"], result["mi_token"])]
    result["session_remaining_seconds"] = min(remaining) if None not in remaining else None
    return result


def credit_windows(today=None, years=5):
    today = today or date.today()
    windows = []
    for offset in range(years):
        month = date(today.year - offset, today.month, 1)
        next_month = (date(month.year + 1, 1, 1) if month.month == 12 else
                      date(month.year, month.month + 1, 1))
        start = date(next_month.year - 1, next_month.month, 1)
        end = today if offset == 0 else next_month - timedelta(days=1)
        windows.append((start.strftime("%d-%m-%Y"), end.strftime("%d-%m-%Y")))
    return windows


def wait_for(page, js_cond, timeout_s=20, poll_ms=500, desc=""):
    """Dynamic poll: return True when js_cond is truthy, False on timeout."""
    import time
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            if page.evaluate(f"() => !!({js_cond})"):
                return True
        except Exception:
            pass
        page.wait_for_timeout(poll_ms)
    return False


def goto_login(page):
    page.goto(AUTHZ.format(nonce=random.random() * 10, state=random.random() * 10),
              wait_until="domcontentloaded", timeout=45000)
    page.wait_for_selector('input[name="accountId"], input#accountId', timeout=20000)
    m = re.search(r"authorization_id=([a-z0-9]+)", page.url)
    return m.group(1) if m else None


def submit_cpf(page, cpf_masked, *, short_pauses=False):
    return _submit_cpf(page, cpf_masked, short_pauses=short_pauses, type_text=human_type)


def _authorize_meu_inss(page, host, landing_host):
    if (landing_host == "meu.inss.gov.br" and host == "sso.acesso.gov.br"
            and page.get_by_text("Serviço: Meu INSS - Site", exact=True).is_visible()):
        authorize = page.get_by_role("button", name="Autorizar", exact=True)
        if authorize.is_visible():
            authorize.click(timeout=10000)
            page.wait_for_url(lambda url: urlsplit(url).hostname == landing_host,
                              timeout=30000)
            return True
    return False


def submit_password(page, password, landing_host="meu.inss.gov.br", *, short_pauses=False):
    return _submit_password(page, password, landing_host, short_pauses=short_pauses,
                            type_text=human_type, detect_failure=login_failure,
                            authorize=_authorize_meu_inss)


def harvest_tokens(page, cpf_full, timeout_s=20):
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        failure = login_failure(page)
        if failure:
            raise failure
        try:
            vals = page.evaluate("() => ({auth: localStorage.getItem('ifs_auth'),"
                                 " mi: localStorage.getItem('miToken')})")
        except Exception:
            vals = {}
        if vals.get("auth") and vals.get("mi"):
            s, h = api_session(vals["auth"], vals["mi"])
            try:
                r = s.get(f"{API}/usuarioservices/info/{cpf_full}?refreshPedidos=false",
                          headers=h, timeout=3)
                if r.status_code == 200:
                    return vals
            except requests.RequestException:
                pass
            finally:
                s.close()
        page.wait_for_timeout(1000)
    return {"auth": None, "mi": None}


def api_session(auth, mi):
    s = requests.Session()
    s.headers.update({"User-Agent": UA, "Accept": "application/json",
                      "Referer": "https://meu.inss.gov.br/"})
    return s, {"Authorization": "Bearer " + auth, "mitoken": mi}


def concession_letters(auth, mi, output_dir, *, benefit_numbers=None, session=None, executor=None):
    benefits = token_claims(mi).get("nbs", [])
    if not isinstance(benefits, list) or any(not re.fullmatch(r"[0-9]{1,15}", str(nb)) for nb in benefits):
        raise ValueError("Invalid benefit numbers in session")
    if benefit_numbers is not None:
        selected = list(dict.fromkeys(map(str, benefit_numbers)))
        if any(nb not in set(map(str, benefits)) for nb in selected):
            raise ValueError("Concession benefit outside current session")
        benefits = selected
    output_dir = Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    if session is None:
        with api_session(auth, mi)[0] as client:
            headers = dict(client.headers, Authorization="Bearer " + auth, mitoken=mi)
    else:
        headers = dict(session.headers, Authorization="Bearer " + auth, miToken=mi)

    def download(nb):
        result = {"benefit_number": nb, "http_status": None, "file": None}
        started = time.monotonic()
        response = None
        try:
            response = requests.get(f"{API}/calculoBeneficioServices/concalPdf/{nb}",
                                    headers=headers, timeout=30, allow_redirects=False)
            result["download_ms"] = round((time.monotonic() - started) * 1000)
            result["http_status"] = response.status_code
            if response.status_code != 200:
                result["error"] = "Carta unavailable" if response.status_code == 404 else "Carta request failed"
            elif not response.content.startswith(b"%PDF-"):
                result["error"] = "Response is not a PDF"
            else:
                filename = f"carta-concessao-{nb}.pdf"
                path = output_dir / filename
                with path.open("wb") as fh:
                    path.chmod(0o600)
                    fh.write(response.content)
                result.update(file=filename, size_bytes=len(response.content))
                parsing = time.monotonic()
                try:
                    result["parsed"] = parse_concession_pdf(path)
                except (OSError, subprocess.SubprocessError, RuntimeError):
                    result["parse_error"] = "pdf_text_extraction_failed"
                finally:
                    result["parse_ms"] = round((time.monotonic() - parsing) * 1000)
        except requests.RequestException:
            result["error"] = "Carta request timed out or could not connect"
        except OSError:
            result.update(file=None, error="Carta could not be saved")
        finally:
            if response is not None:
                response.close()
        result["elapsed_s"] = round(time.monotonic() - started, 1)
        return result

    with nullcontext(executor) if executor is not None else ThreadPoolExecutor(max_workers=5) as pool:
        return list(pool.map(download, dict.fromkeys(map(str, benefits))))


def extract(cpf_full, auth, mi, windows=None, *, session=None, include_userinfo=True, executor=None):
    """Keep successful windows when a sibling times out or returns invalid JSON."""
    s, h = api_session(auth, mi) if session is None else (session, {})
    cpf_id = cpf_full.lstrip("0")
    out = {"windows": [], "creditos": [], "beneficios": None}
    windows = credit_windows() if windows is None else list(windows)
    headers = dict(s.headers, **h)

    def get_window(window):
        a, b = window
        started = time.monotonic()
        result = {"window": f"{a}/{b}", "status": None}
        body = None
        try:
            rr = requests.get(f"{API}/hiscreServices/historicocreditos/{cpf_id}/{a}/{b}",
                              headers=headers, timeout=30, allow_redirects=False)
            try:
                result["status"] = rr.status_code
                if rr.status_code == 200:
                    body = rr.json()
                    credits = body.get("creditosTO", []) if isinstance(body, dict) else None
                    if (not isinstance(credits, list) or any(not isinstance(c, dict)
                            or not isinstance(c.get("idCredito"), (int, str)) for c in credits)
                            or not isinstance(body.get("listaNbHiscreTO", []), list)):
                        body = None
                        result["error"] = "invalid_response"
                    else:
                        result["n_credits"] = len(credits)
                elif rr.status_code != 404:
                    result["error"] = "http_error"
            finally:
                rr.close()
        except ValueError:
            result["error"] = "invalid_response"
        except requests.RequestException:
            result["error"] = "network_error"
        result["elapsed_s"] = round(time.monotonic() - started, 1)
        return result, body

    with nullcontext(executor) if executor is not None else ThreadPoolExecutor(max_workers=5) as pool:
        futures = [pool.submit(get_window, window) for window in windows]
        if include_userinfo:
            started = time.monotonic()
            try:
                r = s.get(f"{API}/usuarioservices/info/{cpf_full}?refreshPedidos=false",
                          headers=h, timeout=30, allow_redirects=False)
                out["userinfo_status"] = r.status_code
                r.close()
            except requests.RequestException:
                out.update(userinfo_status=None, userinfo_error="network_error")
            finally:
                if session is None:
                    s.close()
            out["userinfo_s"] = round(time.monotonic() - started, 1)
        elif session is None:
            s.close()
        credits = {}
        benefits = []
        for future in futures:
            w, body = future.result()
            if body is not None and not w.get("error"):
                for benefit in body.get("listaNbHiscreTO", []):
                    if benefit not in benefits:
                        benefits.append(benefit)
                for c in body.get("creditosTO", []):
                    credits[c["idCredito"]] = c
            out["windows"].append(w)
    out["beneficios"] = benefits
    out["n_unique_credits"] = len(credits)
    out["creditos"] = [credits[k] for k in sorted(credits, key=str)]
    return out
