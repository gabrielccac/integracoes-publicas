"""Generate the hosted REST login OpenAPI document without importing the service."""

import json
from pathlib import Path

from . import hosted

OUTPUT = Path(__file__).resolve().parents[2] / "openapi" / "hosted-openapi.json"
JOB = "/v1/auth/jobs"


def build_openapi():
    schemas = {}
    paths = {}

    def ref(model):
        name = model.__name__
        if name not in schemas:
            schema = model.model_json_schema(ref_template="#/components/schemas/{model}")
            schemas.update(schema.pop("$defs", {}))
            schemas[name] = schema
        return {"$ref": f"#/components/schemas/{name}"}

    def response(description, *models):
        result = {"description": description}
        if models:
            refs = [ref(model) for model in models]
            schema = refs[0] if len(refs) == 1 else {"oneOf": refs}
            result["content"] = {"application/json": {"schema": schema}}
        return result

    def add(path, method, summary, success, *, status="200", errors=None, body=None, parameters=()):
        responses = {status: response(summary, success)}
        if path != "/healthz":
            responses["401"] = response("unauthorized", hosted.ErrorResponse)
            responses["401"]["headers"] = {"WWW-Authenticate": {"schema": {"type": "string"}}}
            responses["500"] = response("service_error", hosted.ErrorResponse)
            if method == "post":
                responses["413"] = response("request_too_large", hosted.ErrorResponse)
        if errors:
            responses.update(errors)
        operation = {"summary": summary, "responses": responses}
        if path == "/healthz":
            operation["security"] = []
        if parameters:
            operation["parameters"] = list(parameters)
        if body is not None:
            operation["requestBody"] = {
                "required": True,
                "content": {"application/json": {"schema": ref(body)}},
            }
        item = paths.setdefault(path, {})
        item[method] = operation
        if method == "get":
            item["head"] = {
                **operation,
                "responses": {
                    code: {key: value for key, value in entry.items() if key != "content"}
                    for code, entry in responses.items()
                },
            }
        return responses[status]

    def error(description):
        return response(description, hosted.ErrorResponse)

    add("/healthz", "get", "Check service health", hosted.HealthResponse, errors={
        "503": response("Login worker unavailable", hosted.WorkerUnavailableResponse),
    })
    add(JOB, "post", "Queue a login or retrieve a job by idempotency key",
        hosted.AuthJobQueuedResponse, status="202", body=hosted.AuthJobRequest, parameters=({
            "name": "Idempotency-Key",
            "in": "header",
            "description": "Optional client-scoped key for replaying a login job.",
            "schema": {"type": "string", "pattern": "^[A-Za-z0-9_-]{8,128}$"},
        },), errors={
            "400": error("invalid_json, invalid_fields, invalid_credentials_input, or invalid_idempotency_key"),
            "404": error("job_not_found"),
            "429": error("login_queue_full or client_queue_full"),
        })
    add(JOB + "/{job_id}", "get", "Read a login job; succeeded includes oauth_code",
        hosted.AuthJobStatusResponse, errors={
        "404": error("job_not_found"),
    })

    for path, item in paths.items():
        if "{" in path:
            name = path.split("{", 1)[1].split("}", 1)[0]
            item["parameters"] = [{
                "name": name, "in": "path", "required": True, "schema": {"type": "string"},
                "description": "Opaque identifier scoped to the authenticated client.",
            }]

    return {
        "openapi": "3.1.0",
        "info": {"title": "Hosted Meu INSS OAuth Code API", "version": "1.0.0"},
        "paths": paths,
        "security": [{"clientBearer": []}],
        "components": {
            "schemas": schemas,
            "securitySchemes": {"clientBearer": {"type": "http", "scheme": "bearer"}},
        },
    }


def render_openapi():
    return (json.dumps(build_openapi(), indent=2, sort_keys=True) + "\n").encode("utf-8")


def main():
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT.write_bytes(render_openapi())


if __name__ == "__main__":
    main()
