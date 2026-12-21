"""Wire models shared by the hosted browser-login REST service."""

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator


class HealthResponse(BaseModel):
    status: Literal["ok"] = Field(description="Service is available.")
    service: Literal["meu-inss"] = Field(description="Hosted service name.")
    version: str = Field(description="Hosted service version.")


class WorkerUnavailableResponse(BaseModel):
    status: Literal["worker_unavailable"] = Field(description="The login worker has stopped.")


class ErrorResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    error: str = Field(description="Sanitized service error code.")


class HostedRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)


class AuthJobRequest(HostedRequest):
    cpf: str = Field(
        pattern=r"^(?:[0-9]{11}|[0-9]{3}\.[0-9]{3}\.[0-9]{3}-[0-9]{2})$",
        description="CPF as eleven ASCII digits, with optional standard punctuation.",
    )
    password: str = Field(
        min_length=1, max_length=256, repr=False,
        description="Gov.br password.", json_schema_extra={"writeOnly": True},
    )

    @field_validator("password", mode="wrap")
    @classmethod
    def validate_password(cls, value, handler):
        # Preserve the existing Python length check for escaped surrogate code points.
        if isinstance(value, str) and 1 <= len(value) <= 256:
            return value
        return handler(value)


class AuthJobStatusResponse(BaseModel):
    job_id: str = Field(description="Opaque login job identifier.")
    status: Literal["queued", "running", "succeeded", "failed"] = Field(description="Current job state.")
    created_at: float = Field(description="Job creation time in Unix seconds.")
    queue_position: int | None = Field(description="One-based wait position while queued.")
    oauth_code: str | None = Field(
        description="OAuth authorization code from INSS on success; exchange it directly at the INSS token endpoint.",
    )
    code: str | None = Field(description="Sanitized completion code, when available.")
    timing: dict[str, Any] | None = Field(description="Login diagnostics and timings, when available.")


class AuthJobQueuedResponse(AuthJobStatusResponse):
    """Current job state, including an existing job on idempotency replay."""
