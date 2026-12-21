"""Vision solver message content: text prompt, reference image, composite grid, batch."""
import os
from unittest.mock import patch

from PIL import Image

from captcha import solver


class Response:
    def __init__(self, content="[1]"):
        self.content = content

    def close(self):
        pass

    def raise_for_status(self):
        pass

    def json(self):
        return {"choices": [{"message": {"content": self.content}}],
                "usage": {"prompt_tokens": 1}}


def _image(color="red"):
    return Image.new("RGB", (24, 24), color)


def _content_from(post):
    return post.call_args.kwargs["json"]["messages"][0]["content"]


def test_prompt_text_uses_text_instruction_and_tile_images():
    tiles = [_image() for _ in range(9)]
    with patch.dict(os.environ, {"OPENROUTER_API_KEY": "k"}), \
         patch.object(solver.requests, "post", return_value=Response("[2,5]")) as post:
        picks = solver.solve(None, tiles, "test", prompt_text="Clique no animal que pode voar.")
    assert picks == [2, 5]
    content = _content_from(post)
    assert "Clique no animal que pode voar." in content[0]["text"]
    assert sum(1 for part in content if part["type"] == "image_url") == 9


def test_prompt_text_with_reference_adds_reference_image():
    tiles = [_image() for _ in range(9)]
    with patch.dict(os.environ, {"OPENROUTER_API_KEY": "k"}), \
         patch.object(solver.requests, "post", return_value=Response("[1]")) as post:
        solver.solve(None, tiles, "test", ref_img=_image("green"), prompt_text="x")
    content = _content_from(post)
    images = [part for part in content if part["type"] == "image_url"]
    assert len(images) == 10
    assert "REFERENCE" in content[0]["text"]


def test_solve_requires_header_or_prompt():
    with patch.dict(os.environ, {"OPENROUTER_API_KEY": "k"}):
        try:
            solver.solve(None, [_image()] * 9, "test")
        except ValueError as error:
            assert "prompt text" in str(error)
        else:
            raise AssertionError("expected ValueError")


def test_composite_grid_is_one_labelled_image():
    tiles = [_image() for _ in range(9)]
    with patch.dict(os.environ, {"OPENROUTER_API_KEY": "k"}), \
         patch.object(solver.requests, "post", return_value=Response("[3]")) as post:
        picks = solver.solve(None, tiles, "test", prompt_text="Clique no gato", composite=True)
    assert picks == [3]
    content = _content_from(post)
    images = [part for part in content if part["type"] == "image_url"]
    assert len(images) == 1
    assert "3x3 grid" in content[0]["text"]


def test_batch_with_prompt_text_numbers_candidates():
    tiles = [_image() for _ in range(18)]
    with patch.dict(os.environ, {"OPENROUTER_API_KEY": "k"}), \
         patch.object(solver.requests, "post", return_value=Response("[2, 18]")) as post:
        picks = solver.solve(None, tiles, "test", prompt_text="x", batch=True)
    assert picks == [2, 18]
    content = _content_from(post)
    assert sum(1 for part in content if part["type"] == "image_url") == 18
    assert content[-2]["text"] == "Candidate 18:"
