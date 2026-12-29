"""Backward-compatible imports for HTTP diagnostics."""
from auth.http_errors import (
    MAX_TRACE_EVENTS as MAX_TRACE_EVENTS,
    append_trace as append_trace,
    buffered_length as buffered_length,
    byte_length as byte_length,
    content_type_category as content_type_category,
    cookie_count as cookie_count,
    endpoint as endpoint,
    headers_length as headers_length,
    method_category as method_category,
    observe as observe,
    redirect_metadata as redirect_metadata,
    request_failure as request_failure,
    route as route,
    server_family as server_family,
)
