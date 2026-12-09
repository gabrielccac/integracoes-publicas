"""Resolução do hCaptcha do credenciamento: rodadas, confirmação e códigos."""

from __future__ import annotations

import io
from contextlib import redirect_stderr

from auth.govbr import AuthError
from captcha import hcaptcha
from captcha.interactions import DynamicInteractions

from .token import PASSWORD_SELECTOR

MODEL = "meta/muse-spark-1.3-contributor"

MAX_ROUNDS = 3

CAPTCHA_MODAL_SECONDS = 10



def solve_captcha(page, images, receipt, api_key, selector=PASSWORD_SELECTOR):
    """Resolve o hCaptcha até o widget liberar, confirmando a seleção antes de submeter.

    Sem confirmação o envio era cego: esperava 2,5 s fixos e submetia, mesmo quando um
    clique não registrava. A conferência dos marcadores substitui a espera fixa por uma
    condição — e transforma "clique perdido" em ``captcha_selection_not_confirmed``,
    que é um código passageiro e ganha outra tentativa em vez de virar falha muda.
    """
    selection = DynamicInteractions(short_clicks=True)
    receipt["selection_backend"] = "visual"
    try:
        for round_index in range(MAX_ROUNDS):
            if hcaptcha.page_state(page, selector).get("done"):
                break
            with redirect_stderr(io.StringIO()):
                done, info = hcaptcha.solve_round(page, images, round_index, MODEL, "minimal",
                                                  selector, api_key=api_key,
                                                  interactions=selection)
            receipt.setdefault("rounds", []).append({key: info[key] for key in
                ("round", "modal_wait_s", "capture_s", "extract_s", "solve_s",
                 "click_s", "verdict_s") if isinstance(info.get(key), (int, float))})
            if info.get("reclicked"):
                receipt.setdefault("reclicks", []).append({"round": round_index,
                                                           "tiles": info["reclicked"]})
            if info.get("why") == "selection_not_confirmed":
                raise AuthError("captcha_selection_not_confirmed")
            if "solve_error" in info:
                raise AuthError("solver_provider_error")
            if done or hcaptcha.page_state(page, selector).get("done"):
                break
    finally:
        receipt["selection"] = selection.metrics
    if not page.query_selector(selector):
        raise AuthError("captcha_not_accepted")
