"""Execução real que guarda os desafios do hCaptcha e o custo de cada rodada."""
import json, shutil, sys
from pathlib import Path

from captcha import hcaptcha
from dataprev import flow

OUT = Path(sys.argv[sys.argv.index("--out") + 1])
CAPTURAS = OUT / "capturas"
original = hcaptcha.solve_round


def instrumentado(page, out_dir, rnd, model, *args, **kwargs):
    resultado = original(page, out_dir, rnd, model, *args, **kwargs)
    destino = CAPTURAS / f"r{rnd}"
    destino.mkdir(parents=True, exist_ok=True)
    for arquivo in Path(out_dir).glob(f"r{rnd}-*.png"):
        shutil.copy2(arquivo, destino / arquivo.name)
    done, info = resultado
    with (OUT / "rodadas.jsonl").open("a", encoding="utf-8") as registro:
        registro.write(json.dumps({"done": done, **info}, ensure_ascii=False, default=str) + "\n")
    return resultado


hcaptcha.solve_round = instrumentado
sys.argv = ["flow", "--out", str(OUT), "--document", "comprovante", "--retry", "0"]
raise SystemExit(flow.main())
