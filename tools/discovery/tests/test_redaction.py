"""Responsibility: unit tests for log_endpoints.py redaction, truncation, record
shape, payment-route skipping, and the mitmproxy addon's JSONL writing."""

import json
from pathlib import Path

import pytest

import log_endpoints as le

FAKE_JWT = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJmYWtlLXVzZXIifQ.FAKE_SIGNATURE_123"
FAKE_CARD = "4111 1111 1111 1111"
FAKE_CARD_COMPACT = "4111111111111111"
FAKE_EMAIL = "student@example.com"
FAKE_PHONE = "(212) 555-0199"


def test_redact_headers_hides_auth_cookies_tokens_and_keeps_benign():
    headers = {
        "Authorization": "Bearer super-secret-token-value",
        "Cookie": "session=abc123; tracking=xyz",
        "Set-Cookie": "sid=deadbeef; HttpOnly",
        "X-Api-Key": "key-1234567890",
        "X-Auth-Token": "tok-abcdef",
        "X-Device-Id": "8f14e45f-ceea-467a-9c1e-0d6b3b4b1a2c",
        "Content-Type": "application/json",
        "X-Request-Id": "req-42",
    }
    cleaned = le.redact_headers(headers)
    assert cleaned["Authorization"] == le.REDACTED
    assert cleaned["Cookie"] == le.REDACTED
    assert cleaned["Set-Cookie"] == le.REDACTED
    assert cleaned["X-Api-Key"] == le.REDACTED
    assert cleaned["X-Auth-Token"] == le.REDACTED
    assert cleaned["X-Device-Id"] == headers["X-Device-Id"]
    assert cleaned["Content-Type"] == "application/json"
    assert cleaned["X-Request-Id"] == "req-42"


def test_redact_headers_accepts_list_of_pairs():
    cleaned = le.redact_headers([("authorization", "Bearer abcdef123456"), ("accept", "application/json")])
    assert cleaned["authorization"] == le.REDACTED
    assert cleaned["accept"] == "application/json"


def test_is_sensitive_key_classifies_names():
    for key in (
        "token",
        "access_token",
        "refreshToken",
        "idToken",
        "apiKey",
        "X-Api-Key",
        "password",
        "passwd",
        "Cookie",
        "set-cookie",
        "session_id",
        "auth",
        "key",
        "client_secret",
        "X-Auth-Token",
        "signature",
    ):
        assert le.is_sensitive_key(key), key
    for key in (
        "status",
        "machineId",
        "cycleMinutes",
        "label",
        "type",
        "location_id",
        "include",
        "priceCents",
        "estimatedEndAt",
        "X-Device-Id",
    ):
        assert not le.is_sensitive_key(key), key


def test_redact_query_hides_sensitive_values_keeps_benign():
    query = "location_id=1042&token=abc123secret&api_key=xyz789&include=status&email=student%40example.com"
    cleaned = le.redact_query(query)
    assert "abc123secret" not in cleaned
    assert "xyz789" not in cleaned
    assert "student" not in cleaned
    assert "location_id=1042" in cleaned
    assert "include=status" in cleaned
    assert "token=[REDACTED]" in cleaned
    assert "api_key=[REDACTED]" in cleaned


def test_redact_text_scrubs_jwt_bearer_email_phone_card():
    text = (
        f"scheme Bearer abcdef1234567890 user={FAKE_EMAIL} "
        f"phone={FAKE_PHONE} card={FAKE_CARD} compact={FAKE_CARD_COMPACT} jwt={FAKE_JWT} "
        "Authorization: Bearer abcdef0987654321"
    )
    cleaned = le.redact_text(text)
    for secret in (
        "abcdef1234567890",
        "abcdef0987654321",
        FAKE_EMAIL,
        FAKE_CARD,
        FAKE_CARD_COMPACT,
        FAKE_JWT,
        "555-0199",
    ):
        assert secret not in cleaned
    assert le.REDACTED in cleaned
    assert "Bearer [REDACTED]" in cleaned
    assert "Authorization: [REDACTED]" in cleaned


def test_redact_text_keeps_iso_timestamps_and_non_card_numbers():
    text = (
        '{"updatedAt":"2025-09-14T18:02:05.000Z",'
        '"serverTime":"2025-09-14T18:02:18.000Z",'
        '"priceCents":225,"cycleMinutes":36,"machineId":"48213"}'
    )
    cleaned = le.redact_text(text)
    assert cleaned == text


@pytest.mark.parametrize("phone", ["(212) 555-0199", "212-555-0199", "+1 212 555 0199", "+12125550199"])
def test_phone_formats_are_redacted(phone):
    cleaned = le.redact_text(f"call me at {phone} please")
    assert "555" not in cleaned
    assert le.REDACTED in cleaned


def test_non_luhn_long_number_is_not_treated_as_card():
    value = 1700000000000  # 13-digit epoch milliseconds
    while le.luhn_valid(str(value)):
        value += 1
    text = f'{{"createdAt":{value}}}'
    assert le.redact_text(text) == text


def test_redact_json_redacts_nested_secret_keys_and_string_values():
    payload = {
        "access_token": "tok-1234567890",
        "user": {
            "email": FAKE_EMAIL,
            "phone": "+1 212-555-0199",
            "cardNumber": FAKE_CARD,
        },
        "machines": [
            {
                "id": "48213",
                "status": "available",
                "note": f"contact {FAKE_EMAIL} or use {FAKE_JWT}",
            }
        ],
        "headers": {"Authorization": "Bearer abcdef123456"},
    }
    cleaned = le.redact_json(payload)
    serialized = json.dumps(cleaned)
    for secret in (
        "tok-1234567890",
        FAKE_EMAIL,
        "555-0199",
        FAKE_CARD,
        "abcdef123456",
        FAKE_JWT,
    ):
        assert secret not in serialized
    assert cleaned["access_token"] == le.REDACTED
    assert cleaned["machines"][0]["id"] == "48213"
    assert cleaned["machines"][0]["status"] == "available"


def test_redact_text_scrubs_key_value_secrets_in_form_bodies():
    body = "grant_type=password&username=student%40example.com&password=hunter2hunter2&api_key=abc123xyz"
    cleaned = le.redact_text(body)
    assert "hunter2hunter2" not in cleaned
    assert "abc123xyz" not in cleaned
    assert "grant_type=password" in cleaned
    assert "password=[REDACTED]" in cleaned


def test_process_body_redacts_json_and_keeps_shape():
    raw = json.dumps(
        {
            "token": "abc123",
            "machines": [{"id": "48213", "status": "in_use", "updatedAt": "2025-09-14T18:02:05.000Z"}],
        }
    ).encode()
    body, truncated = le.process_body(raw, "application/json")
    assert truncated is False
    parsed = json.loads(body)
    assert parsed["token"] == le.REDACTED
    assert parsed["machines"][0]["status"] == "in_use"
    assert parsed["machines"][0]["updatedAt"] == "2025-09-14T18:02:05.000Z"


def test_process_body_handles_non_json_text_and_invalid_json():
    body, truncated = le.process_body(
        f"not json but has {FAKE_EMAIL} and token=abcdef123456789".encode(),
        "text/plain",
    )
    assert truncated is False
    assert FAKE_EMAIL not in body
    assert "abcdef123456789" not in body

    broken_json = '{"token": "abc123secret", "user": "student@example.com"'.encode()
    body2, _ = le.process_body(broken_json, "application/json")
    assert "abc123secret" not in body2
    assert FAKE_EMAIL not in body2


def test_process_body_truncates_to_20kb_by_bytes():
    big = ("a" * 50_000).encode()
    body, truncated = le.process_body(big, "text/plain")
    assert truncated is True
    assert len(body.encode("utf-8")) <= le.MAX_BODY_BYTES
    assert body.endswith("...[truncated]")

    big_json = json.dumps({"status": "available", "blob": "b" * 50_000}).encode()
    body_json, truncated_json = le.process_body(big_json, "application/json")
    assert truncated_json is True
    assert len(body_json.encode("utf-8")) <= le.MAX_BODY_BYTES


def test_process_body_omits_binary_content():
    body, _ = le.process_body(b"\x89PNG\r\n\x1a\n" + b"\x00" * 100, "image/png")
    assert body.startswith("[binary content omitted:")
    assert "PNG" not in body


def test_build_record_has_expected_fields_and_no_headers():
    record = le.build_record(
        method="get",
        host="API.LaundryVendor.Example",
        path="/v2/machines/48213/status",
        query="token=abc123secret&include=status",
        status=200,
        body=json.dumps({"status": "available", "email": FAKE_EMAIL}).encode(),
        content_type="application/json; charset=utf-8",
        timestamp="2025-09-14T18:02:24.550Z",
    )
    assert record["timestamp"] == "2025-09-14T18:02:24.550Z"
    assert record["method"] == "GET"
    assert record["host"] == "api.laundryvendor.example"
    assert record["path"] == "/v2/machines/48213/status"
    assert "abc123secret" not in record["query"]
    assert record["status"] == 200
    assert record["contentType"] == "application/json"
    assert "headers" not in record
    assert FAKE_EMAIL not in record["body"]
    assert len(record["body"].encode("utf-8")) <= le.MAX_BODY_BYTES
    assert set(record.keys()) == {
        "timestamp",
        "method",
        "host",
        "path",
        "query",
        "status",
        "contentType",
        "truncated",
        "body",
    }


@pytest.mark.parametrize(
    "host,path",
    [
        ("api.stripe.com", "/v1/charges"),
        ("api.laundryvendor.example", "/v2/wallet/add-funds"),
        ("pay.laundryvendor.example", "/v2/checkout"),
        ("api.laundryvendor.example", "/v2/machines/48213/payment"),
        ("api.braintreegateway.com", "/client_token"),
    ],
)
def test_payment_like_traffic_is_flagged(host, path):
    assert le.is_payment_like(host, path)


@pytest.mark.parametrize(
    "host,path",
    [
        ("api.laundryvendor.example", "/v2/machines/48213/status"),
        ("api.laundryvendor.example", "/v2/locations"),
        ("api.laundryvendor.example", "/v2/rooms/7b3f9c2a-1d4e-4f6a-9b8c-0a1b2c3d4e5f/machines"),
        ("api.laundryvendor.example", "/v2/health"),
    ],
)
def test_normal_laundry_traffic_is_not_payment_like(host, path):
    assert not le.is_payment_like(host, path)


class FakeRequest:
    def __init__(self, method, url, pretty_host):
        self.method = method
        self.url = url
        self.pretty_host = pretty_host


class FakeResponse:
    def __init__(self, status_code, headers, content):
        self.status_code = status_code
        self.headers = headers
        self._content = content

    def get_content(self):
        return self._content


class FakeFlow:
    def __init__(self, method, url, pretty_host, status_code, headers, content):
        self.request = FakeRequest(method, url, pretty_host)
        self.response = FakeResponse(status_code, headers, content)


def test_addon_writes_redacted_jsonl_and_skips_payment_traffic(tmp_path: Path, monkeypatch):
    capture_file = tmp_path / "nested" / "capture.jsonl"
    monkeypatch.setenv("CAPTURE_FILE", str(capture_file))
    logger = le.EndpointLogger()

    logger.response(
        FakeFlow(
            "GET",
            "https://api.laundryvendor.example/v2/machines/48213/status?token=abc123secret",
            "api.laundryvendor.example",
            200,
            {"content-type": "application/json"},
            json.dumps({"status": "available", "email": FAKE_EMAIL}).encode(),
        )
    )
    logger.response(
        FakeFlow(
            "POST",
            "https://api.laundryvendor.example/v2/wallet/add-funds",
            "api.laundryvendor.example",
            200,
            {"content-type": "application/json"},
            b'{"balance": 1000}',
        )
    )
    logger.response(
        FakeFlow(
            "POST",
            "https://api.stripe.com/v1/charges",
            "api.stripe.com",
            200,
            {"content-type": "application/json"},
            b'{"id": "ch_123"}',
        )
    )

    lines = capture_file.read_text(encoding="utf-8").strip().splitlines()
    assert len(lines) == 1
    record = json.loads(lines[0])
    assert record["method"] == "GET"
    assert record["host"] == "api.laundryvendor.example"
    assert record["path"] == "/v2/machines/48213/status"
    assert "abc123secret" not in record["query"]
    assert record["status"] == 200
    assert FAKE_EMAIL not in record["body"]
    assert json.loads(record["body"])["status"] == "available"
    assert record["truncated"] is False
