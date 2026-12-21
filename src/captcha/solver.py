"""OpenRouter vision solver: header crop + 9 tiles -> tile indices to click.
Reads OPENROUTER_API_KEY from env. Model passed via --model (user benchmarks).
"""
import base64
import io
import json
import os
import re

import requests
from PIL import Image

API = "https://openrouter.ai/api/v1/chat/completions"


def _b64(img: Image.Image, scale=2) -> str:
    if scale != 1:
        img = img.resize((img.width * scale, img.height * scale), Image.LANCZOS)
    buf = io.BytesIO()
    img.convert("RGB").save(buf, format="JPEG", quality=90)
    return base64.b64encode(buf.getvalue()).decode()


PROMPT = (
    "You solve an hCaptcha image challenge (Brazilian Portuguese). "
    "Image 0 is the task header (instruction + reference item). "
    "Images 1-9 are the 3x3 grid tiles in row-major order (1=top-left, 9=bottom-right). "
    "Read the instruction, decide which tiles match, and reply with ONLY a JSON array "
    "of tile numbers (1-9), e.g. [1,5,6,7]. No other text."
)


PROMPT_REF = (
    "You solve an hCaptcha image challenge (Brazilian Portuguese). "
    "Image 0 is the task instruction text. "
    "Image 1 is the REFERENCE item named/shown by the instruction. "
    "Images 2-10 are the 3x3 grid tiles in row-major order (2=top-left, 10=bottom-right). "
    "Select tiles matching the instruction relative to the reference item, and reply "
    "with ONLY a JSON array of tile numbers (2-10 mapped back to 1-9 grid positions), "
    "e.g. [1,5,6,7]. No other text."
)

PROMPT_TEXT = (
    "You solve an hCaptcha image challenge (Brazilian Portuguese). "
    "The instruction is: \"{instruction}\". "
    "Images 1-9 are the 3x3 grid tiles in row-major order (1=top-left, 9=bottom-right). "
    "Decide which tiles match the instruction and reply with ONLY a JSON array "
    "of tile numbers (1-9), e.g. [1,5,6,7]. If none match, reply []. No other text."
)

PROMPT_TEXT_REF = (
    "You solve an hCaptcha image challenge (Brazilian Portuguese). "
    "The instruction is: \"{instruction}\". "
    "The first image is the REFERENCE item named/shown by the instruction. "
    "Images 2-10 are the 3x3 grid tiles in row-major order (2=top-left, 10=bottom-right). "
    "Select tiles matching the instruction relative to the reference item, and reply "
    "with ONLY a JSON array of tile numbers (2-10 mapped back to 1-9 grid positions), "
    "e.g. [1,5,6,7]. No other text."
)

PROMPT_GRID = (
    "You solve an hCaptcha image challenge (Brazilian Portuguese). "
    "The instruction is: \"{instruction}\". "
    "The image is a 3x3 grid of tiles; each tile has its index number (1-9) drawn in its "
    "top-left corner, row-major (1=top-left, 9=bottom-right). Decide which tiles match "
    "the instruction and reply with ONLY a JSON array of tile numbers (1-9), e.g. [1,5,6,7]. "
    "If none match, reply []. No other text."
)

PROMPT_GRID_REF = (
    "You solve an hCaptcha image challenge (Brazilian Portuguese). "
    "The instruction is: \"{instruction}\". "
    "The first image is the REFERENCE item named/shown by the instruction. "
    "The second image is a 3x3 grid of tiles; each tile has its index number (1-9) drawn in "
    "its top-left corner, row-major (1=top-left, 9=bottom-right). Select tiles matching the "
    "instruction relative to the reference item and reply with ONLY a JSON array of tile "
    "numbers (1-9), e.g. [1,5,6,7]. If none match, reply []. No other text."
)


def _grid_image(tiles):
    """One labelled 3x3 composite of the nine tiles (2x scale, index in each corner)."""
    from PIL import ImageDraw, ImageFont

    scale = 2
    cells = [tile.convert("RGB").resize((tile.width * scale, tile.height * scale)) for tile in tiles]
    cell_w = max(cell.width for cell in cells)
    cell_h = max(cell.height for cell in cells)
    gap = 4
    cols = 3
    rows = (len(cells) + cols - 1) // cols
    canvas = Image.new("RGB", (cols * cell_w + (cols - 1) * gap, rows * cell_h + (rows - 1) * gap), "white")
    draw = ImageDraw.Draw(canvas)
    font = ImageFont.load_default(size=max(14, round(min(cell_w, cell_h) * 0.22)))
    for index, cell in enumerate(cells):
        row, col = divmod(index, cols)
        x = col * (cell_w + gap)
        y = row * (cell_h + gap)
        canvas.paste(cell, (x, y))
        label = str(index + 1)
        box = draw.textbbox((0, 0), label, font=font)
        draw.rectangle([x + 2, y + 2, x + 2 + (box[2] - box[0]) + 10, y + 2 + (box[3] - box[1]) + 10], fill="black")
        draw.text((x + 7, y + 5), label, fill="yellow", font=font)
    return canvas


def _content(header_img, tiles, ref_img, *, batch, prompt_text, composite=False):
    """User message content for one vision call (text instruction or header image)."""
    def image(img):
        return {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + _b64(img)}}
    if prompt_text is not None:
        if batch:
            content = [{"type": "text", "text": (
                f"The hCaptcha task instruction is: \"{prompt_text}\". Classify ALL {len(tiles)} "
                "candidate images against that SAME instruction. Return ONLY a JSON array of matching "
                "candidate numbers. Candidates are explicitly numbered below.")}]
            if ref_img is not None:
                content.extend([{"type": "text", "text": "Reference item for the instruction:"}, image(ref_img)])
            for index, tile in enumerate(tiles, 1):
                content.extend([{"type": "text", "text": f"Candidate {index}:"}, image(tile)])
            return content
        if composite and len(tiles) == 9:
            text = (PROMPT_GRID_REF if ref_img is not None else PROMPT_GRID).format(instruction=prompt_text)
            content = [{"type": "text", "text": text}]
            if ref_img is not None:
                content.extend([{"type": "text", "text": "Reference item:"}, image(ref_img)])
            content.append(image(_grid_image(tiles)))
            return content
        if ref_img is None:
            content = [{"type": "text", "text": PROMPT_TEXT.format(instruction=prompt_text)}]
        else:
            content = [{"type": "text", "text": PROMPT_TEXT_REF.format(instruction=prompt_text)},
                       {"type": "text", "text": "Reference item:"}, image(ref_img),
                       {"type": "text", "text": "Tiles (numbered 1-9 row-major in reply):"}]
        content.extend(image(tile) for tile in tiles)
        return content
    if batch:
        content = [{"type": "text", "text": (
            f"Read the hCaptcha task instruction in the first image. Then classify ALL {len(tiles)} "
            "candidate images against that SAME instruction. Return ONLY a JSON array of matching "
            "candidate numbers. Candidates are explicitly numbered below; do not number the "
            "instruction or reference image.")}, image(header_img)]
        if ref_img is not None:
            content.extend([{"type": "text", "text": "Reference item for the instruction:"}, image(ref_img)])
        for index, tile in enumerate(tiles, 1):
            content.extend([{"type": "text", "text": f"Candidate {index}:"}, image(tile)])
        return content
    if ref_img is None:
        content = [{"type": "text", "text": PROMPT}, image(header_img),
                   {"type": "text", "text": "Tiles 1-9:"}]
    else:
        content = [{"type": "text", "text": PROMPT_REF}, image(header_img),
                   {"type": "text", "text": "Reference item:"}, image(ref_img),
                   {"type": "text", "text": "Tiles (numbered 1-9 row-major in reply):"}]
    content.extend(image(tile) for tile in tiles)
    return content


def solve(header_img: Image.Image | None, tiles, model: str, timeout=90, ref_img=None,
          reasoning_effort=None, usage=None, api_key=None, *, batch=False,
          session=None, prompt_text: str | None = None, composite: bool = False) -> list[int]:
    key = api_key if api_key is not None else os.environ.get("OPENROUTER_API_KEY", "")
    if not key:
        raise RuntimeError("OPENROUTER_API_KEY not set")
    if prompt_text is None and header_img is None:
        raise ValueError("header image or prompt text is required")
    content = _content(header_img, tiles, ref_img, batch=batch, prompt_text=prompt_text,
                       composite=composite)
    # Avoid reserving credits for the provider's 65k-token output default.
    body = {"model": model, "messages": [{"role": "user", "content": content}],
            "max_tokens": 4096, "usage": {"include": True}}
    if reasoning_effort:
        body["reasoning"] = {"effort": reasoning_effort}
    transport = session if session is not None else requests
    r = transport.post(API, headers={"Authorization": f"Bearer {key}",
                                     "Content-Type": "application/json"},
                      json=body, timeout=timeout)
    try:
        r.raise_for_status()
        result = r.json()
    finally:
        r.close()
    if usage is not None:
        usage.update(result.get("usage") or {})
    text = result["choices"][0]["message"]["content"]
    m = re.search(r"\[[\d,\s]*\]", text)
    if not m:
        raise ValueError(f"no JSON array in model reply: {text[:200]}")
    values = json.loads(m.group(0))
    if batch and any(type(value) is not int or not 1 <= value <= len(tiles) for value in values):
        raise ValueError("invalid_batch_indices")
    idx = [int(x) for x in values if 1 <= int(x) <= (len(tiles) if batch else 9)]
    return sorted(set(idx))
