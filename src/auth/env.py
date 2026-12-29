"""Load local environment files for CLI workflows."""
import os
from pathlib import Path


PROJECT_ROOT = Path(__file__).resolve().parents[2]
if not (PROJECT_ROOT / "runner.py").exists():
    PROJECT_ROOT = Path.cwd()


def load_dotenv(project_root=PROJECT_ROOT):
    here = str(project_root)
    for p in (os.path.join(here, ".env"), os.path.join(os.getcwd(), ".env")):
        if os.path.exists(p):
            for line in open(p):
                line = line.strip()
                if line and "=" in line and not line.startswith("#"):
                    k, v = line.split("=", 1)
                    os.environ.setdefault(k.strip(), v.strip())


def load_env_file(path):
    """Read literal values, without evaluating shell syntax or interpolating secrets."""
    values = {}
    for raw in Path(path).read_text(encoding="utf-8-sig").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.removeprefix("export ").split("=", 1)
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        values[key.strip()] = value
    return values
