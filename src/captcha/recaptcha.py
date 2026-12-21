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


def _tile_srcs(tiles, count: int) -> list[str]:
    result = []
    for index in range(count):
        try:
            result.append(tiles.nth(index).get_attribute("src") or "")
        except PlaywrightError:
            result.append("")
    return result


def _bframe(page):
    return next((frame for frame in page.frames if "bframe" in (frame.url or "")), None)


def _wait_images_ready(page, tiles, count: int, timeout: float = 4) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            ready = tiles.locator("img").evaluate_all(
                "els => els.length > 0 && els.every(e => e.complete && e.naturalWidth > 5)")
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


def _capture_grid(page, bframe):
    last_error = None
    for _attempt in range(3):
        try:
            tiles = bframe.locator("td.rc-imageselect-tile")
            tiles.first.wait_for(timeout=10000)
            count = tiles.count()
            page.wait_for_timeout(300)
            _wait_images_ready(page, tiles, count)
            boxes = [tiles.nth(index).bounding_box() for index in range(count)]
            if any(not box or box.get("width", 0) <= 0 or box.get("height", 0) <= 0 for box in boxes):
                raise RuntimeError("tile_box_missing")
            instruction = _instructions(bframe)
            if not instruction:
                raise RuntimeError("instruction_missing")
            png = page.screenshot(timeout=5000)
            image = Image.open(io.BytesIO(png)).convert("RGB")
            crops = []
            for box in boxes:
                if box is None:
                    raise RuntimeError("tile_box_missing")
                x = max(0, int(box["x"]))
                y = max(0, int(box["y"]))
                right = min(image.width, int(box["x"] + box["width"]))
                bottom = min(image.height, int(box["y"] + box["height"]))
                if right <= x or bottom <= y:
                    raise RuntimeError("tile_outside_viewport")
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
            return instruction, count, tiles, buffer.getvalue()
        except PlaywrightError as error:
            last_error = error
            page.wait_for_timeout(500)
        except RuntimeError as error:
            last_error = error
            page.wait_for_timeout(500)
    raise RecaptchaError("capture_failed:" + type(last_error).__name__)


def _ask_tiles(api_key: str, instruction: str, count: int, sheet: bytes, session) -> list[int]:
    prompt = PROMPT.format(instruction=instruction, count=count)
    content = [
        {"type": "text", "text": prompt},
        {"type": "image_url", "image_url": {
            "url": "data:image/jpeg;base64," + base64.b64encode(sheet).decode()}},
    ]
    body = {
        "model": MODEL,
        "messages": [{"role": "user", "content": content}],
        "max_tokens": 512,
        "reasoning": {"effort": "minimal"},
        "usage": {"include": True},
    }
    for _attempt in range(2):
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
        except (requests.RequestException, ValueError):
            raise RecaptchaError("solver_provider_error") from None
        message = ((payload.get("choices") or [{}])[0]).get("message") or {}
        text = message.get("content")
        if isinstance(text, str) and text.strip():
            return parse_picks(text, count)
    raise RecaptchaError("solver_provider_error")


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
                page.goto("https://meu.inss.gov.br/", wait_until="commit", timeout=60000)
                page.wait_for_timeout(1600)
                page.mouse.move(280, 260)
                page.mouse.move(540, 420)
                page.wait_for_timeout(300)
                page.evaluate(
                    """() => new Promise((resolve) => {
                        const script = document.createElement('script');
                        script.src = 'https://www.google.com/recaptcha/api.js?render=explicit&hl=pt-BR';
                        script.onload = () => resolve(true);
                        script.onerror = () => resolve(false);
                        document.head.appendChild(script);
                    })""")
                page.wait_for_timeout(900)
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
                page.wait_for_timeout(900)
                for frame in page.frames:
                    if "anchor" in (frame.url or ""):
                        try:
                            frame.locator(".recaptcha-checkbox-border").click(timeout=4000)
                            break
                        except PlaywrightError:
                            pass
                token = ""
                for _ in range(16):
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
                    before = _tile_srcs(tiles, count)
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
                            after = _tile_srcs(tiles, count)
                            if any(after[i - 1] != before[i - 1] for i in picks):
                                changed = True
                                break
                    if picks and changed:
                        page.wait_for_timeout(300)
                        _wait_images_ready(page, tiles, count, timeout=3)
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
