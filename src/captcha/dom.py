"""DOM reader for the hCaptcha challenge iframe (cross-origin CDP frame).

Reads the prompt text, the nine tile image URLs, the reference image URL and the
advance/verify button directly from the widget DOM instead of screenshots and
pixel grid detection. Tile images are downloaded over HTTP (the signed
``imgs.hcaptcha.com`` URLs need no cookies) and cached by URL. Selection is
confirmed from ``aria-pressed`` instead of screenshot marks, and a new round is
detected from the DOM signature instead of pixel differences.

Used only when the DOM path is enabled; the screenshot extractor in
:mod:`captcha.hcaptcha` remains the fallback when the grid cannot be read.
"""
import io
import json
import time
from concurrent.futures import ThreadPoolExecutor

import requests
from PIL import Image

READ_JS = r"""() => {
  const grid = document.querySelector('.task-grid');
  if (!grid || !grid.getClientRects().length) return null;
  const tasks = [...grid.querySelectorAll('.task')];
  if (tasks.length !== 9) return null;
  const urlOf = (el) => {
    if (!el) return null;
    const bg = getComputedStyle(el).backgroundImage || '';
    const m = /url\(["']?([^"')]+)["']?\)/.exec(bg);
    return m ? m[1] : null;
  };
  const promptEl = document.querySelector('.prompt-text');
  const prompt = promptEl ? (promptEl.textContent || '').trim() : '';
  const refs = [...document.querySelectorAll('.challenge-example .image')]
    .map(urlOf).filter(Boolean);
  const entries = tasks.map((task) => {
    const r = task.getBoundingClientRect();
    const img = task.querySelector('.image');
    return {
      url: urlOf(img || task),
      label: task.getAttribute('aria-label'),
      pressed: task.getAttribute('aria-pressed'),
      rect: [r.x, r.y, r.width, r.height],
    };
  });
  const btn = document.querySelector('.button-submit');
  const br = btn ? btn.getBoundingClientRect() : null;
  const button = btn && br ? {
    text: (btn.innerText || '').trim(),
    aria: btn.getAttribute('aria-label'),
    rect: [br.x, br.y, br.width, br.height],
  } : null;
  const signature = JSON.stringify([prompt, refs, entries.map(e => [e.url, e.label]), button && button.text]);
  return JSON.stringify({ prompt, tasks: entries, refs, button, signature });
}"""

IFRAME_JS = """() => {
  const out = [];
  document.querySelectorAll('iframe').forEach((f) => {
    const r = f.getBoundingClientRect();
    if ((f.src || '').includes('hcaptcha') && r.width > 50)
      out.push({x: r.x, y: r.y, w: r.width, h: r.height});
  });
  return out;
}"""

STATE_JS = """(successSelector) => ({
  tok: ((document.querySelector('[name="h-captcha-response"]') || {value: ''}).value || '').length,
  done: !!(successSelector && document.querySelector(successSelector)),
  frames: document.querySelectorAll('iframe[src*="hcaptcha"]').length
})"""

IMAGE_CACHE_SIZE = 64
_IMAGE_CACHE = {}
_IMAGE_ORDER = []


def _parse(raw) -> dict | None:
    if raw is None:
        return None
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError:
            return None
    return raw if isinstance(raw, dict) else None


def _frame_offset(page, frame):
    """Top-left content-box offset of the challenge iframe in page coordinates."""
    viewport = getattr(frame, "_viewport_offset", None)
    if callable(viewport):
        try:
            result = viewport()
            if isinstance(result, tuple) and len(result) == 2:
                return float(result[0]), float(result[1])
        except Exception:
            pass
    try:
        boxes = [b for b in page.evaluate(IFRAME_JS)
                 if 250 < b["w"] < 450 and 400 < b["h"] < 700 and -50 < b["y"] < 300]
    except Exception:
        boxes = []
    if boxes:
        return float(boxes[0]["x"]), float(boxes[0]["y"])
    return 0.0, 0.0


def _state(page, frame, data: dict):
    tasks = []
    for entry in data.get("tasks", []):
        rect = entry.get("rect") or [0, 0, 0, 0]
        tasks.append({
            "url": entry.get("url"),
            "label": entry.get("label"),
            "pressed": entry.get("pressed") == "true",
            "rect": tuple(float(value) for value in rect[:4]),
        })
    button = data.get("button")
    if button and button.get("rect"):
        button = {"text": button.get("text"), "aria": button.get("aria"),
                  "rect": tuple(float(value) for value in button["rect"][:4])}
    else:
        button = None
    return {
        "frame": frame,
        "offset": _frame_offset(page, frame),
        "prompt": data.get("prompt") or "",
        "tasks": tasks,
        "refs": list(data.get("refs") or []),
        "button": button,
        "signature": data.get("signature") or "",
    }


def read(page, timeout_s=0.0):
    """Current challenge from the DOM, or None when the grid is not readable yet."""
    deadline = time.monotonic() + max(0.0, timeout_s)
    while True:
        for frame in list(page.frames):
            url = getattr(frame, "url", "") or ""
            if "hcaptcha" not in url and "newassets" not in url:
                continue
            try:
                data = _parse(frame.evaluate(READ_JS))
            except Exception:
                continue
            if data and data.get("tasks"):
                return _state(page, frame, data)
        if time.monotonic() >= deadline:
            return None
        page.wait_for_timeout(120)


def pressed(frame):
    """Set of tile indices (1-based) currently marked aria-pressed=true."""
    try:
        data = _parse(frame.evaluate(READ_JS))
    except Exception:
        return None
    if not data:
        return None
    return {index + 1 for index, task in enumerate(data.get("tasks", []))
            if task.get("pressed") == "true"}


def _download(url, timeout):
    cached = _IMAGE_CACHE.get(url)
    if cached is not None:
        return cached
    response = requests.get(url, timeout=timeout)
    response.raise_for_status()
    image = Image.open(io.BytesIO(response.content)).convert("RGB")
    _IMAGE_CACHE[url] = image
    _IMAGE_ORDER.append(url)
    if len(_IMAGE_ORDER) > IMAGE_CACHE_SIZE:
        _IMAGE_CACHE.pop(_IMAGE_ORDER.pop(0), None)
    return image


def load_images(state, session=None, timeout=20):
    """Download the nine tile images (and the reference, when present) in parallel.

    The signed ``imgs.hcaptcha.com`` URLs need no cookies, so a plain parallel GET
    is used; ``session`` is accepted for call-site compatibility.
    """
    urls = [task["url"] for task in state["tasks"]]
    if any(not url for url in urls):
        raise ValueError("tile url missing")
    refs = state.get("refs") or []
    all_urls = urls + ([refs[0]] if refs else [])
    with ThreadPoolExecutor(max_workers=min(10, len(all_urls))) as pool:
        images = list(pool.map(lambda url: _download(url, timeout), all_urls))
    tiles = images[:len(urls)]
    ref_img = images[-1] if refs else None
    return tiles, ref_img


def click_tile(page, state, index, click_fn):
    tasks = state.get("tasks", [])
    if not 1 <= index <= len(tasks):
        return False
    x, y, w, h = tasks[index - 1]["rect"]
    ox, oy = state["offset"]
    click_fn(page, ox + x + w / 2, oy + y + h / 2)
    return True


def click_verify(page, state, click_fn):
    button = state.get("button")
    if not button:
        return False
    x, y, w, h = button["rect"]
    ox, oy = state["offset"]
    click_fn(page, ox + x + w / 2, oy + y + h / 2)
    return True


def wait_selection(frame, picks, timeout_ms=2500):
    """Wait until aria-pressed matches picks and stays stable briefly."""
    wanted = set(picks)
    started = time.monotonic()
    deadline = started + timeout_ms / 1000
    observed = set()
    stable_since = None
    while True:
        current = pressed(frame)
        if current is not None:
            observed = current
            if observed == wanted:
                if stable_since is None:
                    stable_since = time.monotonic()
                if (time.monotonic() - stable_since) * 1000 >= 120:
                    return True, observed
            else:
                stable_since = None
        if time.monotonic() >= deadline:
            return False, observed
        time.sleep(0.05)


def _page_state(page, success_selector):
    try:
        return page.evaluate(STATE_JS, success_selector)
    except Exception:
        return {"tok": 0, "done": False, "frames": -1}


def await_verdict(page, state, success_selector=None, timeout_s=15):
    """Wait for the token/success field or a new challenge signature (no screenshots)."""
    started = time.monotonic()
    deadline = started + timeout_s
    signature = state["signature"]
    result = _page_state(page, success_selector)
    next_round = False
    while time.monotonic() < deadline and not (result["tok"] > 0 or result["done"]):
        page.wait_for_timeout(120)
        result = _page_state(page, success_selector)
        if result["tok"] > 0 or result["done"]:
            next_round = True
            break
        fresh = read(page)
        if fresh is not None and fresh["signature"] != signature:
            next_round = True
            break
    return result, next_round, round(time.monotonic() - started, 1)
