"""Check local Python imports without loading any integrations."""
import ast
from graphlib import CycleError, TopologicalSorter
from importlib.util import resolve_name
from pathlib import Path
from sys import stdlib_module_names

import pytest

SRC = Path(__file__).resolve().parents[1] / "src"
INTEGRATIONS = {"inss", "dataprev", "comprasnet"}
SHARED = {"auth", "captcha"}


def _imports(tree, package, modules):
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            yield from (alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            base = node.module or ""
            if node.level:
                base = resolve_name("." * node.level + base, package)
            if base.startswith("src."):
                base = base.removeprefix("src.")
            elif base == "src":
                base = ""
            for alias in node.names:
                child = ".".join(filter(None, (base, alias.name)))
                yield child if child in modules else base


@pytest.fixture(scope="module")
def import_graph():
    files = {}
    for path in sorted(SRC.rglob("*.py")):
        parts = path.relative_to(SRC).with_suffix("").parts
        package = parts[-1] == "__init__"
        name = ".".join(parts[:-1] if package else parts)
        files[name] = (path, name if package else name.rpartition(".")[0])

    graph = {}
    for name, (path, package) in files.items():
        tree = ast.parse(path.read_text(encoding="utf-8-sig"), filename=str(path))
        dependencies = set()
        for target in _imports(tree, package, files):
            target = target.removeprefix("src.")
            if target in files:
                dependencies.add(target)
            # Importing a submodule from outside its package also loads its package.
            parent = target.rpartition(".")[0]
            while parent:
                if parent in files and name != parent and not name.startswith(parent + "."):
                    dependencies.add(parent)
                parent = parent.rpartition(".")[0]
        graph[name] = dependencies
    return graph


def test_no_circular_imports(import_graph):
    try:
        TopologicalSorter(import_graph).prepare()
    except CycleError as error:
        pytest.fail("Circular import: " + " -> ".join(error.args[1]))


def _assert_no_imports(graph, sources, forbidden):
    violations = [
        f"{source} imports {target}"
        for source, targets in graph.items()
        for target in sorted(targets)
        if source.split(".")[0] in sources
        and target.split(".")[0] in forbidden - {source.split(".")[0]}
    ]
    assert not violations, "\n".join(violations)


def test_integrations_do_not_import_each_other(import_graph):
    _assert_no_imports(import_graph, INTEGRATIONS, INTEGRATIONS)


def test_shared_packages_do_not_import_integrations(import_graph):
    _assert_no_imports(import_graph, SHARED, INTEGRATIONS)


def test_contracts_only_import_stdlib_and_pydantic():
    allowed = stdlib_module_names | {"__future__", "contracts", "pydantic"}
    violations = []
    for path in sorted((SRC / "contracts").rglob("*.py")):
        package = ".".join(path.parent.relative_to(SRC).parts)
        tree = ast.parse(path.read_text(encoding="utf-8-sig"), filename=str(path))
        for target in _imports(tree, package, {}):
            if target.split(".")[0] not in allowed:
                violations.append(f"{path.relative_to(SRC)} imports {target}")
    assert not violations, "\n".join(violations)
