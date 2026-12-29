"""Solve the Meu INSS HISCRE reCAPTCHA v2 challenge with the OpenRouter vision model.

The invisible v3 widget is not reliable from automated Chrome because the INSS
backend rejects low-trust tokens. The challenge widget with the public
``captchaSiteKeyDesafio`` key returns a token accepted on the base HISCRE path.
"""
import base64
import io
import json
import re
import time

import requests
from PIL import Image, ImageDraw
from playwright.sync_api import Error as PlaywrightError
from playwright.sync_api import sync_playwright

from captcha.browser import chrome_binary

SITE_KEY = "6LcUaIkeAAAAANhzdzkoRao671i3gzRFj-RRSUSW"
MODEL = "meta/muse-spark-1.3"
FALLBACK_MODEL = "meta/muse-ember-1.1"
OPENROUTER_API = "https://openrouter.ai/api/v1/chat/completions"
PROMPT = (
    "You solve a Google reCAPTCHA v2 image selection challenge shown in Brazilian Portuguese. "
    "Instruction: {instruction!r}. The single image is a grid of {count} tiles in row-major order, "
    "numbered 1..N from top-left. Select every tile that contains the requested object; "
    "return [] when none match. Reply with ONLY a JSON array of tile numbers, e.g. [2,7]."
)


class RecaptchaError(RuntimeError):
    def __init__(self, code: str):
        self.code = code
        super().__init__(code)


def parse_picks(text: str, count: int) -> list[int]:
    found = re.search(r"\[[\d,\s]*\]", text or "")
    if not found:
        raise RecaptchaError("solver_provider_error")
    try:
        values = json.loads(found.group(0))
    except ValueError:
        raise RecaptchaError("solver_provider_error") from None
    if not isinstance(values, list) or any(type(value) is not int for value in values):
        raise RecaptchaError("solver_provider_error")
    return sorted({value for value in values if 1 <= value <= count})


def _tile_srcs(bframe) -> list[str]:
    try:
        return bframe.evaluate(
            """() => Array.from(document.querySelectorAll('td.rc-imageselect-tile')).map(
                td => { const image = td.querySelector('img');
                        return (image && (image.currentSrc || image.src)) || ''; })""")
    except PlaywrightError:
        return []


def _bframe(page):
    frames = [frame for frame in page.frames if "bframe" in (frame.url or "")]
    for frame in frames:
        try:
            box = frame.frame_element().bounding_box()
            if box and box["width"] > 0 and box["height"] > 0:
                return frame
        except PlaywrightError:
            continue
    return frames[0] if frames else None


def _wait_images_ready(page, bframe, timeout: float = 4) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            ready = bframe.evaluate(
                """() => { const images = Array.from(
                        document.querySelectorAll('td.rc-imageselect-tile img'));
                    return images.length > 0 && images.every(
                        image => image.complete && image.naturalWidth > 5); }""")
            if ready:
                page.wait_for_timeout(250)
                return True
        except PlaywrightError:
            pass
        page.wait_for_timeout(150)
    return False


def _instructions(bframe) -> str:
    for selector in (".rc-imageselect-desc-wrapper", ".rc-imageselect-desc-no-canonical",
                     ".rc-imageselect-desc"):
        locator = bframe.locator(selector)
        try:
            if locator.count() > 0:
                text = " ".join(locator.first.inner_text(timeout=2000).split())
                if text:
                    return text
        except PlaywrightError:
            continue
    return ""


def _tile_rects(bframe):
    rects = bframe.evaluate(
        """() => Array.from(document.querySelectorAll('td.rc-imageselect-tile')).map(
            e => { const r = e.getBoundingClientRect();
                   return [r.x, r.y, r.width, r.height]; })""")
    if not rects or any(len(rect) != 4 or rect[2] <= 0 or rect[3] <= 0 for rect in rects):
        raise RuntimeError("tile_box_missing")
    return rects


def _build_sheet(png: bytes, body: dict, rects, count: int) -> bytes:
    image = Image.open(io.BytesIO(png)).convert("RGB")
    if body["width"] <= 0 or body["height"] <= 0:
        raise RuntimeError("challenge_body_missing")
    scale_x = image.width / body["width"]
    scale_y = image.height / body["height"]
    crops = []
    for rect in rects:
        x = max(0, int(round((rect[0] - body["x"]) * scale_x)))
        y = max(0, int(round((rect[1] - body["y"]) * scale_y)))
        right = min(image.width, int(round((rect[0] + rect[2] - body["x"]) * scale_x)))
        bottom = min(image.height, int(round((rect[1] + rect[3] - body["y"]) * scale_y)))
        if right - x < 8 or bottom - y < 8:
            raise RuntimeError("tile_crop_invalid")
        crops.append(image.crop((x, y, right, bottom)))
    cols = 3 if count <= 9 else 4
    cell = 200
    sheet = Image.new("RGB", (cols * cell, ((count + cols - 1) // cols) * cell), "white")
    draw = ImageDraw.Draw(sheet)
    for index, tile in enumerate(crops):
        cell_x = (index % cols) * cell
        cell_y = (index // cols) * cell
        sheet.paste(tile.resize((cell, cell), Image.Resampling.LANCZOS), (cell_x, cell_y))
        draw.rectangle([cell_x + 2, cell_y + 2, cell_x + 42, cell_y + 34],
                       fill="white", outline="black")
        draw.text((cell_x + 10, cell_y + 8), str(index + 1), fill="black")
    buffer = io.BytesIO()
    sheet.save(buffer, format="JPEG", quality=88)
    return buffer.getvalue()


def _capture_grid(page, bframe):
    last_error = None
    for _attempt in range(4):
        stage = "tile_grid_missing"
        try:
            deadline = time.monotonic() + 8
            count = 0
            while time.monotonic() < deadline:
                try:
                    count = bframe.evaluate(
                        "() => document.querySelectorAll('td.rc-imageselect-tile').length")
                except PlaywrightError:
                    count = 0
                if count:
                    break
                page.wait_for_timeout(150)
            if not count:
                raise RuntimeError("tile_grid_missing")
            stage = "tile_images_not_ready"
            if not _wait_images_ready(page, bframe, timeout=3):
                raise RuntimeError("tile_images_not_ready")
            stage = "tile_grid_changed"
            first_rects = _tile_rects(bframe)
            page.wait_for_timeout(120)
            rects = _tile_rects(bframe)
            if len(rects) != len(first_rects):
                raise RuntimeError("tile_grid_changed")
            if any(abs(rects[index][0] - first_rects[index][0]) > 1
                   or abs(rects[index][1] - first_rects[index][1]) > 1
                   for index in range(len(rects))):
                raise RuntimeError("tile_grid_moved")
            count = len(rects)
            stage = "instruction_missing"
            instruction = _instructions(bframe)
            if not instruction:
                raise RuntimeError("instruction_missing")
            stage = "screenshot"
            png = bframe.locator("body").screenshot(timeout=5000)
            stage = "body_missing"
            body = bframe.evaluate(
                "() => { const r = document.body.getBoundingClientRect();"
                " return {x: r.x, y: r.y, width: r.width, height: r.height}; }")
            stage = "sheet"
            sheet = _build_sheet(png, body, rects, count)
            return instruction, count, bframe.locator("td.rc-imageselect-tile"), sheet
        except PlaywrightError:
            last_error = RuntimeError(stage + "_timeout")
            page.wait_for_timeout(300)
        except RuntimeError as error:
            last_error = error
            page.wait_for_timeout(300)
    raise RecaptchaError("capture_failed:" + str(last_error))


def _ask_tiles(api_key: str, instruction: str, count: int, sheet: bytes, session) -> list[int]:
    prompt = PROMPT.format(instruction=instruction, count=count)
    content = [
        {"type": "text", "text": prompt},
        {"type": "image_url", "image_url": {
            "url": "data:image/jpeg;base64," + base64.b64encode(sheet).decode()}},
    ]
    last_reason = "unknown"
    for model in (MODEL, MODEL, FALLBACK_MODEL):
        body = {
            "model": model,
            "messages": [{"role": "user", "content": content}],
            "max_tokens": 1024,
            "reasoning": {"effort": "minimal"},
            "usage": {"include": True},
        }
        try:
            response = session.post(
                OPENROUTER_API,
                headers={"Authorization": "Bearer " + api_key, "Content-Type": "application/json"},
                json=body,
                timeout=60,
            )
            try:
                response.raise_for_status()
                payload = response.json()
            finally:
                response.close()
        except requests.HTTPError as error:
            status = error.response.status_code if error.response is not None else None
            last_reason = f"http_{status}" if status is not None else "http_error"
            continue
        except requests.RequestException:
            last_reason = "request_error"
            continue
        except ValueError:
            last_reason = "invalid_response_json"
            continue
        choice = (payload.get("choices") or [{}])[0]
        message = choice.get("message") or {}
        text = message.get("content")
        if isinstance(text, str) and text.strip():
            try:
                return parse_picks(text, count)
            except RecaptchaError:
                last_reason = "invalid_reply"
                continue
        finish = choice.get("finish_reason") or "empty"
        last_reason = "empty_content:" + str(finish)[:32]
    raise RecaptchaError("solver_provider_error:" + last_reason)


def _widget_token(page) -> str:
    return page.evaluate("() => window.__rcToken || ''")


def challenge_token(api_key: str, *, deadline_s: float = 110) -> str:
    if not api_key:
        raise RecaptchaError("solver_provider_error")
    started = time.monotonic()
    try:
        with sync_playwright() as playwright:
            try:
                browser = playwright.chromium.launch(
                    executable_path=chrome_binary(),
                    headless=True,
                    args=["--no-sandbox", "--disable-blink-features=AutomationControlled",
                          "--disable-features=IsolateOrigins,site-per-process"],
                )
            except Exception:
                raise RecaptchaError("browser_start_failed") from None
            session = requests.Session()
            try:
                probe = browser.new_page()
                user_agent = probe.evaluate("navigator.userAgent").replace(
                    "HeadlessChrome", "Chrome").replace("Headless", "")
                probe.close()
                context = browser.new_context(
                    user_agent=user_agent,
                    viewport={"width": 1366, "height": 900},
                    locale="pt-BR",
                    timezone_id="America/Sao_Paulo",
                    extra_http_headers={"Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8"},
                )
                context.add_init_script(
                    "Object.defineProperty(navigator, 'webdriver', {get: () => undefined});")
                page = context.new_page()
                page.goto("https://meu.inss.gov.br/", wait_until="domcontentloaded", timeout=60000)
                page.wait_for_timeout(1600)
                page.mouse.move(280, 260)
                page.mouse.move(540, 420)
                page.wait_for_timeout(300)
                loaded = page.evaluate(
                    """() => new Promise((resolve) => {
                        const ready = () => !!(window.grecaptcha
                            && typeof window.grecaptcha.render === 'function');
                        if (ready()) { resolve(true); return; }
                        const waitForRender = () => {
                            const deadline = Date.now() + 5000;
                            (function check() {
                                if (ready()) resolve(true);
                                else if (Date.now() >= deadline) resolve(false);
                                else setTimeout(check, 50);
                            })();
                        };
                        const script = document.createElement('script');
                        script.src = 'https://www.google.com/recaptcha/api.js?render=explicit&hl=pt-BR';
                        script.onload = waitForRender;
                        script.onerror = () => resolve(false);
                        document.head.appendChild(script);
                    })""")
                if not loaded:
                    raise RecaptchaError("recaptcha_script_unavailable")
                page.wait_for_timeout(100)
                page.evaluate(
                    """(key) => {
                        const holder = document.createElement('div');
                        holder.id = 'rc-test';
                        holder.style.position = 'fixed';
                        holder.style.top = '20px';
                        holder.style.left = '20px';
                        holder.style.zIndex = '99999';
                        document.body.appendChild(holder);
                        window.__rcToken = '';
                        window.__rcWidget = grecaptcha.render('rc-test', {
                            sitekey: key,
                            callback: (token) => { window.__rcToken = token; },
                            'error-callback': () => { window.__rcToken = ''; }
                        });
                    }""",
                    SITE_KEY,
                )
                clicked = False
                click_deadline = time.monotonic() + 8
                while time.monotonic() < click_deadline and not clicked:
                    for frame in page.frames:
                        if "anchor" in (frame.url or ""):
                            try:
                                frame.locator(".recaptcha-checkbox-border").click(timeout=1500)
                                clicked = True
                                break
                            except PlaywrightError:
                                pass
                    if not clicked:
                        page.wait_for_timeout(250)
                token = ""
                wait_deadline = time.monotonic() + 6
                while time.monotonic() < wait_deadline:
                    page.wait_for_timeout(250)
                    token = _widget_token(page)
                    if token or _bframe(page) is not None:
                        break
                for round_no in range(1, 10):
                    if time.monotonic() - started > deadline_s:
                        raise RecaptchaError("challenge_deadline_exceeded")
                    frame = _bframe(page)
                    if frame is None:
                        page.wait_for_timeout(300)
                        frame = _bframe(page)
                    if frame is None:
                        token = _widget_token(page)
                        if token:
                            break
                        raise RecaptchaError("challenge_frame_missing")
                    instruction, count, tiles, sheet = _capture_grid(page, frame)
                    picks = _ask_tiles(api_key, instruction, count, sheet, session)
                    before = _tile_srcs(frame)
                    for index in picks:
                        try:
                            tiles.nth(index - 1).click(timeout=4000)
                            page.wait_for_timeout(180)
                        except PlaywrightError:
                            pass
                    token = _widget_token(page)
                    if token:
                        break
                    changed = False
                    if picks:
                        wait_deadline = time.monotonic() + 1.4
                        while time.monotonic() < wait_deadline:
                            page.wait_for_timeout(150)
                            after = _tile_srcs(frame)
                            if (len(after) == len(before) and len(after) >= count
                                    and any(index - 1 < len(after) and after[index - 1] != before[index - 1]
                                            for index in picks)):
                                changed = True
                                break
                    if picks and changed:
                        page.wait_for_timeout(300)
                        _wait_images_ready(page, frame, timeout=3)
                        continue
                    try:
                        frame.locator("#recaptcha-verify-button").click(timeout=4000)
                    except PlaywrightError:
                        pass
                    wait_deadline = time.monotonic() + 5
                    while time.monotonic() < wait_deadline:
                        page.wait_for_timeout(200)
                        token = _widget_token(page)
                        if token:
                            break
                        current = _bframe(page)
                        if current is None:
                            continue
                        try:
                            body_text = " ".join(current.locator("body").inner_text(timeout=1500).split())
                        except PlaywrightError:
                            body_text = ""
                        if body_text and instruction[:40] not in body_text:
                            break
                    if token:
                        break
                    if round_no == 9:
                        raise RecaptchaError("challenge_rounds_exhausted")
                token = _widget_token(page)
                if not token:
                    raise RecaptchaError("recaptcha_token_missing")
                return token
            except RecaptchaError:
                raise
            except PlaywrightError:
                raise RecaptchaError("captcha_unsolved") from None
            finally:
                session.close()
                browser.close()
    except RecaptchaError:
        raise
    except Exception:
        raise RecaptchaError("captcha_unsolved") from None
