"""Shared Gov.br browser login steps and workflow helpers."""
import random
import re
import sys
import time
from urllib.parse import urlsplit

from captcha.page_error import PageError


LOGIN_ERRORS = {
    "invalid_credentials": "GOV.BR rejected the CPF or password",
    "two_factor_required": "GOV.BR requires a two-step verification code",
}


class LoginError(RuntimeError):
    def __init__(self, code, evidence):
        super().__init__(LOGIN_ERRORS[code])
        self.code = code
        self.evidence = evidence


def login_failure(page):
    if urlsplit(page.url).hostname != "sso.acesso.gov.br":
        return None
    try:
        for message in page.locator(".br-message:visible").all_inner_texts():
            if (re.search(r"\bERL0003900\b", message)
                    or "usuário e/ou senha inválidos" in message.casefold()):
                provider_code = re.search(r"\bERL[0-9]+\b", message)
                return LoginError("invalid_credentials", {
                    "source": "visible_govbr_message", "selector": ".br-message",
                    "provider_error_code": provider_code[0] if provider_code else None,
                    "message": message.strip(),
                })
        heading = "Confirme sua identidade com a Verificação em duas etapas"
        if (page.locator('input#otpInput[name="otpInput"]:visible').first.is_visible()
                and page.get_by_role("heading", name=heading, exact=True).first.is_visible()):
            return LoginError("two_factor_required", {
                "source": "visible_govbr_otp_challenge", "heading": heading,
                "selector": 'input#otpInput[name="otpInput"]',
            })
    except PageError:
        # Navigation can replace the document while it is being inspected.
        return None
    return None


def human_type(page, selector, text, *, short_pauses=False):
    loc = page.locator(selector).first
    box = loc.bounding_box(timeout=15000)
    page.mouse.move(box["x"] + box["width"] / 2 + random.uniform(-20, 20),
                    box["y"] + box["height"] / 2 + random.uniform(-3, 3), steps=25)
    page.wait_for_timeout(random.randint(100,200) if short_pauses else random.randint(300,700))
    loc.click(timeout=10000)
    page.wait_for_timeout(random.randint(100,200) if short_pauses else random.randint(400,900))
    for ch in text:
        page.keyboard.type(ch, delay=random.randint(90, 220))


def submit_cpf(page, cpf_masked, *, short_pauses=False, type_text=human_type):
    selector='input[name="accountId"], input#accountId'
    if short_pauses:
        type_text(page,selector,cpf_masked,short_pauses=True)
        entered=page.locator(selector).first.input_value()
        if re.sub(r'\D','',entered)!=re.sub(r'\D','',cpf_masked):
            raise RuntimeError('cpf_input_not_ready')
    else:
        type_text(page,selector,cpf_masked)
        page.wait_for_timeout(random.randint(800,1400))
    btn = page.locator('button:has-text("Continuar")').first
    if short_pauses:
        btn.wait_for(state='visible',timeout=10000)
        deadline=time.monotonic()+10
        while not btn.is_enabled():
            if time.monotonic()>=deadline:
                raise RuntimeError('cpf_submit_not_ready')
            page.wait_for_timeout(50)
    box = btn.bounding_box(timeout=10000)
    page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2, steps=30)
    page.wait_for_timeout(random.randint(100,200) if short_pauses else random.randint(500,1000))
    page.mouse.click(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)


def submit_password(page, password, landing_host, *, short_pauses=False,
                    type_text=human_type, detect_failure=login_failure, authorize=None):
    type_text(page, 'input[type="password"]', password, short_pauses=short_pauses)
    if short_pauses:
        entered = page.locator('input[type="password"]').first.input_value()
        if len(entered) != len(password):
            raise RuntimeError('password_input_not_ready')
        page.wait_for_timeout(random.randint(120, 240))
    else:
        page.wait_for_timeout(random.randint(600, 1200))
    btn = page.locator('button:has-text("Continuar"), button[type="submit"]').first
    if short_pauses:
        btn.wait_for(state='visible', timeout=10000)
    bx = btn.bounding_box(timeout=10000)
    page.mouse.move(bx["x"] + bx["width"] / 2, bx["y"] + bx["height"] / 2, steps=30)
    page.wait_for_timeout(random.randint(120, 240) if short_pauses else random.randint(400, 900))
    page.mouse.click(bx["x"] + bx["width"] / 2, bx["y"] + bx["height"] / 2)
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        host = urlsplit(page.url).hostname
        if host == landing_host:
            return
        failure = detect_failure(page)
        if failure:
            raise failure
        if authorize is not None and authorize(page, host, landing_host):
            return
        page.wait_for_timeout(500)


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", file=sys.stderr, flush=True)


def find_page(b, substr="sso.acesso"):
    for c in b.contexts:
        for pg in c.pages:
            try:
                if substr in pg.url:
                    return pg
            except Exception:
                continue
    return None
