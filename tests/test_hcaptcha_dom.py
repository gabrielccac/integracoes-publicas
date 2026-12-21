"""DOM path round orchestration, without a browser or network."""
from unittest.mock import patch

from PIL import Image

from captcha import dom, hcaptcha


class FakeFrame:
    url = "https://newassets.hcaptcha.com/x/"

    def evaluate(self, expression, arg=None):
        return None


def _state():
    return {
        "frame": FakeFrame(),
        "offset": (0.0, 0.0),
        "prompt": "Clique no gato",
        "tasks": [
            {"url": f"u{i}", "label": f"Challenge Image {i + 1}", "pressed": False,
             "rect": (0.0, 0.0, 10.0, 10.0)}
            for i in range(9)
        ],
        "refs": [],
        "button": {"text": "Avançar", "aria": "", "rect": (0.0, 0.0, 10.0, 10.0)},
        "signature": "sig",
    }


def test_solve_round_dom_returns_none_when_grid_missing():
    with patch.object(dom, "read", return_value=None):
        assert hcaptcha.solve_round_dom(None, "unused", 0, "test") is None


def test_solve_round_dom_clicks_picks_and_reports_dom_extraction():
    state = _state()
    tiles = [Image.new("RGB", (8, 8), "red")] * 9
    clicks = []
    with patch.object(dom, "read", return_value=state), \
         patch.object(dom, "load_images", return_value=(tiles, None)), \
         patch.object(hcaptcha, "ask_model", return_value=([2, 5], {})) as ask, \
         patch.object(dom, "click_tile",
                      side_effect=lambda page, st, n, fn: clicks.append(n) or True), \
         patch.object(dom, "wait_selection", return_value=(True, {2, 5})), \
         patch.object(dom, "click_verify", return_value=True), \
         patch.object(dom, "await_verdict",
                      return_value=({"tok": 120, "done": False}, True, 0.2)):
        done, info = hcaptcha.solve_round_dom(None, "unused", 1, "test")
    assert done is True
    assert info["extraction"] == "dom"
    assert info["model_picks"] == [2, 5]
    assert info["submitted"] is True
    assert info["next_round_ready"] is True
    assert info["verdict_s"] == 0.2
    assert clicks == [2, 5]
    assert ask.call_args.kwargs["prompt_text"] == "Clique no gato"


def test_solve_round_dom_reports_unconfirmed_selection():
    state = _state()
    tiles = [Image.new("RGB", (8, 8), "red")] * 9
    with patch.object(dom, "read", return_value=state), \
         patch.object(dom, "load_images", return_value=(tiles, None)), \
         patch.object(hcaptcha, "ask_model", return_value=([2], {})), \
         patch.object(dom, "click_tile", return_value=True), \
         patch.object(dom, "wait_selection", return_value=(False, set())), \
         patch.object(dom, "click_verify", return_value=True):
        done, info = hcaptcha.solve_round_dom(None, "unused", 0, "test")
    assert done is False
    assert info["why"] == "selection_not_confirmed"
