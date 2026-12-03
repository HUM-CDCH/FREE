"""Deployment pins must distinguish the same weights served with different tool parsers."""
import json
import pytest

from kei_exp.kie.extract import pi_vllm_deployment as deployment


def test_pin_changes_when_launch_arguments_change_under_the_same_image(monkeypatch):
    model = "organization/model"
    cmd = [model, "--revision=" + "a" * 40, "--tool-call-parser", "parser-a"]
    files = {"tokenizer.json": "1" * 64, "chat_template.jinja": "2" * 64, "tokenizer_config.json": "3" * 64}
    instances = []
    def inspect(container, field):
        if field == "Id":
            assert container == "model-server"
            return "container-id"
        instances.append(container)
        return cmd if field == "Config.Cmd" else "sha256:" + "4" * 64
    def exec_container(command):
        assert command[:4] == ["docker", "exec", "container-id", "python3"]
        assert command[-2:] == [model, "a" * 40]
        return json.dumps(files).encode()
    monkeypatch.setattr(deployment, "inspect", inspect)
    monkeypatch.setattr(deployment.subprocess, "check_output", exec_container)
    first = deployment.deployment_metadata("model-server", model)
    cmd[-1] = "parser-b"
    second = deployment.deployment_metadata("model-server", model)
    assert first.pop("launchDigest") != second.pop("launchDigest")
    assert first == second and set(instances) == {"container-id"}
    cmd.append("--tokenizer=other")
    with pytest.raises(ValueError, match="unsupported deployed tokenizer"):
        deployment.deployment_metadata("model-server", model)
