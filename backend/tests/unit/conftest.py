import pytest


@pytest.fixture(autouse=True)
def isolated_profile(request, monkeypatch):
    monkeypatch.delenv("FAMILY_MEMBER_NAMES", raising=False)
    monkeypatch.delenv("FAMILY_PROFILE", raising=False)
    # Legacy shared-account cases exercise the isolated ten-slot profile.
    if request.path.stem in {
        "test_family_bindings", "test_family_quota_status", "test_family_admin",
        "test_family_usage", "test_family_usage_summary", "test_family_quota_pools",
    }:
        monkeypatch.setenv("FAMILY_PROFILE", "testing")
