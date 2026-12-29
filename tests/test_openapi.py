"""Offline checks for the hosted REST OpenAPI artifact."""

import json

from contracts.export_openapi import OUTPUT, render_openapi
from inss import hosted
from starlette.routing import Route


def test_openapi_snapshot_matches_exporter():
    assert OUTPUT.read_bytes() == render_openapi()


def test_openapi_path_methods_match_hosted_routes():
    config = hosted.Config("", "", "", {})
    app = hosted.create_app(config, service=object(), start_worker=False)
    registered = {}
    for route in app.app.routes:
        if isinstance(route, Route) and (route.path == "/healthz" or route.path.startswith("/v1/")):
            registered.setdefault(route.path, set()).update(method.lower() for method in route.methods)
    document = json.loads(OUTPUT.read_bytes())
    documented = {
        path: set(item) - {"parameters"}
        for path, item in document["paths"].items()
    }
    assert documented == registered
