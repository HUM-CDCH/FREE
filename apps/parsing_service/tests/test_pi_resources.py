import pytest

from kei_exp.kie.extract import pi_resources


@pytest.mark.parametrize(("digest", "context"), [("old", 32768), ("current", 4096), ("current", None)])
def test_resident_model_must_match_admission(monkeypatch, digest, context):
    provider = {"model": "qwen2.5:test", "url": "http://localhost:11434/v1/chat/completions"}

    def metadata(session, base, path):
        assert path == "/api/ps" and not session.trust_env
        return {"models": [{"name": provider["model"], "digest": digest, "context_length": context}]}

    monkeypatch.setattr(pi_resources, "_metadata", metadata)
    with pytest.raises(ValueError, match="served Ollama context or model"):
        pi_resources.verify_served_context(provider, {"modelDigest": "current"}, 32768)
