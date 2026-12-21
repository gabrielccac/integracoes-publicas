"""DOM reader for the hCaptcha challenge iframe, without a browser or network."""
import io
import json

from PIL import Image

from captcha import dom


def _png_bytes(size=(8, 8), color="red"):
    buffer = io.BytesIO()
    Image.new("RGB", size, color).save(buffer, format="PNG")
    return buffer.getvalue()


class FakeFrame:
    def __init__(self, payload, url="https://newassets.hcaptcha.com/captcha/v1/x/static/"):
        self.url = url
        self.payload = payload
        self.calls = 0

    def evaluate(self, expression, arg=None):
        self.calls += 1
        if callable(self.payload):
            return self.payload(self.calls)
        return self.payload


class FakePage:
    def __init__(self, frames, state=None):
        self.frames = frames
        self.state = state or {"tok": 0, "done": False, "frames": 2}
        self.waits = 0

    def evaluate(self, expression, arg=None):
        return self.state

    def wait_for_timeout(self, ms):
        self.waits += 1


def _read_payload(pressed=None, signature="sig-1", prompt="Clique no gato"):
    pressed = pressed or [False] * 9
    tasks = [
        {
            "url": f"https://imgs.hcaptcha.com/tile-{i}",
            "label": f"Challenge Image {i + 1}",
            "pressed": "true" if pressed[i] else "false",
            "rect": [10 + 130 * (i % 3), 130 + 130 * (i // 3), 120, 120],
        }
        for i in range(9)
    ]
    return json.dumps({
        "prompt": prompt,
        "tasks": tasks,
        "refs": ["https://imgs.hcaptcha.com/ref"],
        "button": {"text": "Avançar", "aria": "página 1 de 2", "rect": [306, 551, 84, 39]},
        "signature": signature,
    })


def test_read_parses_prompt_tiles_reference_button_and_offset():
    frame = FakeFrame(_read_payload())
    frame._viewport_offset = lambda: (100.0, 50.0)
    page = FakePage([FakeFrame(None, url="https://sso.acesso.gov.br/"), frame])
    state = dom.read(page, timeout_s=0)
    assert state is not None
    assert state["prompt"] == "Clique no gato"
    assert len(state["tasks"]) == 9
    assert state["tasks"][0]["url"] == "https://imgs.hcaptcha.com/tile-0"
    assert state["tasks"][0]["pressed"] is False
    assert state["refs"] == ["https://imgs.hcaptcha.com/ref"]
    assert state["button"]["text"] == "Avançar"
    assert state["offset"] == (100.0, 50.0)
    assert state["signature"] == "sig-1"
    assert state["frame"] is frame


def test_read_ignores_foreign_frames_and_missing_grid():
    page = FakePage([FakeFrame(_read_payload(), url="https://sso.acesso.gov.br/")])
    assert dom.read(page, timeout_s=0) is None


def test_click_tile_and_verify_use_iframe_offset():
    frame = FakeFrame(_read_payload())
    frame._viewport_offset = lambda: (100.0, 50.0)
    state = dom.read(FakePage([frame]), timeout_s=0)
    clicks = []
    assert dom.click_tile(None, state, 1, lambda page, x, y: clicks.append((x, y)))
    assert dom.click_tile(None, state, 5, lambda page, x, y: clicks.append((x, y)))
    assert dom.click_verify(None, state, lambda page, x, y: clicks.append((x, y)))
    assert clicks[0] == (170.0, 240.0)
    assert clicks[1] == (300.0, 370.0)
    assert clicks[2] == (448.0, 620.5)
    assert not dom.click_tile(None, state, 10, lambda *a: None)


def test_wait_selection_confirms_from_aria_pressed():
    states = [
        _read_payload(pressed=[True, False, True] + [False] * 6),
        _read_payload(pressed=[True, False, True] + [False] * 6),
        _read_payload(pressed=[True, False, True] + [False] * 6),
    ]
    frame = FakeFrame(lambda call: states[min(call - 1, len(states) - 1)])
    confirmed, observed = dom.wait_selection(frame, [1, 3], timeout_ms=1000)
    assert confirmed is True
    assert observed == {1, 3}


def test_wait_selection_times_out_with_observed_set():
    frame = FakeFrame(_read_payload(pressed=[True] + [False] * 8))
    confirmed, observed = dom.wait_selection(frame, [1, 3], timeout_ms=150)
    assert confirmed is False
    assert observed == {1}


def test_load_images_parallel_cache_and_reference(monkeypatch):
    state = dom.read(FakePage([FakeFrame(_read_payload())]), timeout_s=0)
    calls = []

    class Response:
        content = _png_bytes()

        def raise_for_status(self):
            pass

    def fake_get(url, timeout):
        calls.append(url)
        return Response()

    monkeypatch.setattr(dom.requests, "get", fake_get)
    dom._IMAGE_CACHE.clear()
    dom._IMAGE_ORDER.clear()
    tiles, ref_img = dom.load_images(state)
    assert len(tiles) == 9
    assert ref_img is not None
    assert len(calls) == 10
    tiles_again, ref_again = dom.load_images(state)
    assert len(calls) == 10
    assert ref_again is ref_img
    dom._IMAGE_CACHE.clear()
    dom._IMAGE_ORDER.clear()


def test_await_verdict_detects_new_signature_without_screenshots():
    signatures = iter(["sig-1", "sig-1", "sig-2", "sig-2"])

    def payload(call):
        return _read_payload(signature=next(signatures, "sig-2"))

    frame = FakeFrame(payload)
    state = dom.read(FakePage([frame]), timeout_s=0)
    page = FakePage([frame], state={"tok": 0, "done": False, "frames": 2})
    result, next_round, _elapsed = dom.await_verdict(page, state, None, timeout_s=2)
    assert next_round is True
    assert result["tok"] == 0


def test_await_verdict_returns_token():
    frame = FakeFrame(_read_payload())
    state = dom.read(FakePage([frame]), timeout_s=0)
    page = FakePage([frame], state={"tok": 120, "done": False, "frames": 2})
    result, next_round, _elapsed = dom.await_verdict(page, state, None, timeout_s=1)
    assert result["tok"] == 120
    assert next_round is False
