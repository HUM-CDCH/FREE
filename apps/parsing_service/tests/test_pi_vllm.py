"""Deployment pins must distinguish the same weights served with different tool parsers."""
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import sys
from threading import Thread
from urllib.request import build_opener, ProxyHandler
import pytest

from kei_exp.kie.extract import pi_vllm, pi_vllm_deployment as deployment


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
    monkeypatch.setattr(deployment, "require_access_witness", lambda *_: None)
    first = deployment.deployment_metadata("model-server", model, "0" * 32)
    cmd[-1] = "parser-b"
    second = deployment.deployment_metadata("model-server", model, "0" * 32)
    assert first.pop("launchDigest") != second.pop("launchDigest")
    assert first == second and set(instances) == {"container-id"}
    cmd.append("--tokenizer=other")
    with pytest.raises(ValueError, match="unsupported deployed tokenizer"):
        deployment.deployment_metadata("model-server", model, "0" * 32)


def test_same_model_on_two_endpoints_is_bound_to_the_selected_containers_access_log(monkeypatch, tmp_path):
    model = "organization/model"
    calls = []
    # Each harmless server has independent access logs, like two equally configured deployments.
    def start_endpoint(name, stack):
        path = tmp_path / name
        path.touch()
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                with path.open("a") as log:
                    print(f'127.0.0.1 - "{self.requestline}" {args[1]} OK', file=log)

            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                response = {"version": "0.34.0"} if self.path == "/version" else {"data": [{"id": model, "root": model}]}
                self.wfile.write(json.dumps(response).encode())

        server = stack.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Handler))
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        stack.callback(thread.join)
        stack.callback(server.shutdown)
        return f"http://127.0.0.1:{server.server_port}"

    monkeypatch.setenv("FREE_PI_VLLM_SSH_HOST", "test-ssh")
    monkeypatch.setenv("FREE_PI_VLLM_CONTAINER", "deployment-a")
    # Replace only docker log retrieval. The challenge, HTTP requests, log parser,
    # deadlines, allowlisted metadata and equality of the two server identities are real.
    popen = deployment.subprocess.Popen
    def logs(command, **kwargs):
        assert command == ["docker", "logs", "--since", "2m", "--tail", "512", "--follow", "container-id-a"]
        return popen([sys.executable, "-c", "import pathlib,sys;sys.stdout.buffer.write(pathlib.Path(sys.argv[1]).read_bytes())",
                      str(tmp_path / "deployment-a")], **kwargs)

    monkeypatch.setattr(deployment.subprocess, "Popen", logs)
    def selected(host, container, received_model, nonce):
        assert (host, container, received_model) == ("test-ssh", "deployment-a", model)
        calls.append(nonce)
        deployment.require_access_witness("container-id-a", nonce)
        return {"files": {}, "launchDigest": "1" * 64, "modelRevision": "2" * 40, "serverImage": "sha256:" + "3" * 64}

    monkeypatch.setattr(pi_vllm, "_deployment", selected)
    from kei_exp.kie.extract import pi_vllm_broker as broker
    with ExitStack() as stack:
        first, second = [start_endpoint(name, stack) for name in ("deployment-a", "deployment-b")]
        opener = build_opener(ProxyHandler({}))
        for resource in ("/v1/models", "/version"):
            with opener.open(first + resource, timeout=2) as a, opener.open(second + resource, timeout=2) as b:
                assert json.load(a) == json.load(b)

        endpoint_a, endpoint_b = [base + "/v1/chat/completions" for base in (first, second)]
        with broker.operator_attestation(endpoint_a, model) as socket_a:
            pins = broker.request_pins(endpoint_a, model, socket_a)
            # Target selection belongs to this pilot instance and survives worker restarts.
            with monkeypatch.context() as later_environment:
                later_environment.setenv("FREE_PI_VLLM_CONTAINER", "other")
                assert broker.request_pins(endpoint_a, model, socket_a) == pins
            with pytest.raises(ValueError, match="different endpoint or model"):
                broker.request_pins(endpoint_b, model, socket_a)
        with broker.operator_attestation(endpoint_b, model) as socket_b:
            with pytest.raises(ValueError, match="could not attest"):
                broker.request_pins(endpoint_b, model, socket_b)
    assert len(set(calls)) == 4


def test_restricted_worker_has_only_trial_credentials_and_fails_closed_without_socket(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from experiments.pi_article.pilot import worker_environment
    from kei_exp.kie.extract import pi_resources, pi_vllm_broker as broker
    operator_keys = ("PARSING_TEST_DATABASE_URL", "SSH_AUTH_SOCK", "FREE_PI_VLLM_SSH_HOST",
                     "FREE_PI_VLLM_CONTAINER", "DOCKER_CONFIG", "PGPASSWORD", "SSH_ASKPASS", "LD_PRELOAD")
    for key in operator_keys:
        monkeypatch.setenv(key, "operator-only")
    args = SimpleNamespace(gate="turn", endpoint="http://127.0.0.1:8000/v1/chat/completions", model="organization/model")
    env = worker_environment(args, "trial-worker-db", tmp_path, tmp_path, "/private/verify.sock")
    assert set(env).isdisjoint(operator_keys)
    assert env["KEI_SYSTEM_DATABASE_URL"] == "trial-worker-db" and env[broker.SOCKET_ENV] == "/private/verify.sock"
    assert not list((tmp_path / "worker-home").iterdir()) and env["HOME"] == str(tmp_path / "worker-home")
    monkeypatch.delenv(broker.SOCKET_ENV, raising=False)
    with pytest.raises(ValueError, match="requires an operator attestation socket"):
        pi_resources.resource_pins(args.endpoint, args.model, pi_vllm.POLICY)
