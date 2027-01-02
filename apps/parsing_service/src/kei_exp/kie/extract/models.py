"""Which model serves which extraction call: the deployment's extraction models, a default per role, a run's choice.

For the PDF reader, fields extracts values and reasoning independently checks derived values.
Both roles receive images. Historical text readers can still use a dedicated fields adapter
and route discovery, grounding and arbitration to the instruction model.

Generative models use vLLM or a compatible HTTP server. GLiFormer has a native encoder. A deployment can use its own Codex or
Claude Code login for both roles. The deployment sets the registry.
"""
from __future__ import annotations

import os
import re
from collections.abc import Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal, Protocol

from kei_exp.kie.extract import llm
from kei_exp.kie.extract.llm import Chat, NuExtractChat, OpenAIChat

if TYPE_CHECKING:
    from kei_exp.kie.extract.gliformer import GLiFormerFields

Role = Literal["fields", "reasoning"]
ROLES: tuple[Role, ...] = ("fields", "reasoning")
ROLE: dict[str, Role] = {"document": "fields", "record": "fields", "entry": "fields",
                         "discovery": "reasoning", "grounding": "reasoning", "arbitration": "reasoning",
                         "verification": "reasoning"}


@dataclass(frozen=True)
class ExtractModel:
    key: str
    repo: str                          # the served model id
    url: str                           # chat completions URL, or the native service base URL
    adapter: Literal["instruct", "nuextract", "gliformer", "codex-cli", "claude-code", "openai-compatible"]
    roles: frozenset[Role]
    timeout: float = llm.EXTRACT_TIMEOUT
    context_tokens: int | None = None  # configured only for the compatible HTTP adapter

    def chat(self) -> Chat | GLiFormerFields:
        if self.adapter == "gliformer":
            from kei_exp.kie.extract.gliformer import GLiFormerFields
            return GLiFormerFields(url=self.url, model=self.repo)
        if self.adapter == "codex-cli":
            from kei_exp.kie.extract.codex import CodexChat
            return CodexChat(model=self.repo, url=self.url)
        if self.adapter == "claude-code":
            from kei_exp.kie.extract.claude_code import ClaudeCodeChat
            return ClaudeCodeChat(model=self.repo, url=self.url)
        if self.adapter == "openai-compatible":
            return llm.CompatibleChat(url=self.url, model=self.repo, timeout=self.timeout,
                                      context_tokens=self.context_tokens)
        kind = OpenAIChat if self.adapter == "instruct" else NuExtractChat
        return kind(url=self.url, model=self.repo, timeout=self.timeout)


def registry(environ: Mapping[str, str]) -> dict[str, ExtractModel]:
    """The instruction model always; optional fields backends only where the deployment names their server."""
    provider = environ.get("KEI_EXTRACT_PROVIDER", "vllm")
    if provider not in ("vllm", "openai-compatible", "codex-cli", "claude-code"):
        raise ValueError("KEI_EXTRACT_PROVIDER must be vllm, openai-compatible, codex-cli or claude-code")
    if provider == "codex-cli":
        model = environ.get("KEI_EXTRACT_MODEL")
        if not model:
            raise ValueError("Codex extraction requires KEI_EXTRACT_MODEL")
        return {"instruct": ExtractModel("instruct", model, "codex://local", "codex-cli", frozenset(ROLES))}
    if provider == "claude-code":
        from kei_exp.kie.extract.claude_code import MODEL_ID, URL
        model = environ.get("KEI_EXTRACT_MODEL")
        if not model or not MODEL_ID.fullmatch(model):
            raise ValueError("Claude Code extraction requires KEI_EXTRACT_MODEL to name a full model ID")
        return {"instruct": ExtractModel("instruct", model, URL, "claude-code", frozenset(ROLES))}
    timeout = float(environ.get("KEI_EXTRACT_TIMEOUT", llm.EXTRACT_TIMEOUT))
    if provider == "openai-compatible":
        url = environ.get("KEI_EXTRACT_URL", "")
        model = environ.get("KEI_EXTRACT_MODEL", "").strip()
        context = environ.get("KEI_EXTRACT_CONTEXT_TOKENS", "")
        if not re.fullmatch(r"https?://[^@?#\s]+/chat/completions", url):
            raise ValueError("openai-compatible requires a credential-free KEI_EXTRACT_URL ending in /chat/completions")
        if not model or len(model) > 300:
            raise ValueError("openai-compatible requires KEI_EXTRACT_MODEL")
        if not re.fullmatch(r"[1-9][0-9]{0,8}", context) or int(context) <= llm.COMPATIBLE_FRAMING:
            raise ValueError("openai-compatible requires KEI_EXTRACT_CONTEXT_TOKENS above the framing allowance")
        return {"instruct": ExtractModel("instruct", model, url, "openai-compatible", frozenset(ROLES),
                                          timeout, int(context))}
    models = {"instruct": ExtractModel("instruct", environ.get("KEI_EXTRACT_MODEL", llm.EXTRACT_MODEL),
                                       environ.get("KEI_EXTRACT_URL", llm.EXTRACT_URL), "instruct",
                                       frozenset(ROLES), timeout)}
    if environ.get("KEI_NUEXTRACT_URL"):
        models["nuextract"] = ExtractModel("nuextract", environ.get("KEI_NUEXTRACT_MODEL", llm.NUEXTRACT_MODEL),
                                           environ["KEI_NUEXTRACT_URL"], "nuextract", frozenset({"fields"}), timeout)
    if environ.get("KEI_GLIFORMER_URL"):
        models["gliformer"] = ExtractModel("gliformer", "knowledgator/gliformer-large-v1",
                                           environ["KEI_GLIFORMER_URL"], "gliformer", frozenset({"fields"}))
    return models


def defaults(models: Mapping[str, ExtractModel]) -> dict[Role, str]:
    return {"fields": "nuextract" if "nuextract" in models else "instruct", "reasoning": "instruct"}


EXTRACT_MODELS = registry(os.environ)
DEFAULTS = defaults(EXTRACT_MODELS)  # historical text-reader defaults
PDF_DEFAULTS: dict[Role, str] = {"fields": "instruct", "reasoning": "instruct"}


def resolve(key: str) -> ExtractModel:
    """Resolve saved Codex model IDs locally; planning never performs discovery or rewrites a chosen ID."""
    model = EXTRACT_MODELS.get(key)
    if model is not None:
        return model
    default = EXTRACT_MODELS.get("instruct")
    if default is not None and default.adapter == "codex-cli" and key.startswith("codex:"):
        from kei_exp.kie.extract.codex import MODEL_ID
        repo = key.removeprefix("codex:")
        if MODEL_ID.fullmatch(repo):
            return ExtractModel(key, repo, default.url, "codex-cli", frozenset(ROLES))
    raise ValueError(f"unknown extraction model {key!r}; this deployment serves {sorted(EXTRACT_MODELS)}")


def check(choice: Mapping[str, str]) -> None:
    """Refuse a run's choice the deployment cannot serve; called when the `extract` step validates its request, before any model call."""
    for role, key in choice.items():
        if role not in ROLES:
            raise ValueError(f"{role!r} is not an extraction role (fields, reasoning)")
        model = resolve(key)
        if role not in model.roles:
            raise ValueError(f"{key!r} cannot take the {role} role")


class Choice(Protocol):  # what routing reads of `run.Options`
    models: dict[str, str] | None


def routes(options: Choice) -> dict[Role, str]:
    """The registry key serving each role: the run's choice over the deployment's defaults."""
    if getattr(options, "reader", None):
        return {**PDF_DEFAULTS, **(options.models or {})}
    return {**DEFAULTS, **(options.models or {})}


@dataclass(frozen=True)
class Router:
    """The backend each role uses. `model` names the fields model that read the values."""
    fields: Chat | GLiFormerFields
    reasoning: Chat
    runtime: object | None = None  # durable call capture adapter
    scheduler: object | None = None  # local parallel call scheduler

    def for_stage(self, stage: str) -> Chat:
        role = ROLE.get(stage)
        if role is None:
            raise ValueError(f"stage {stage!r} has no role")
        client = self.fields if role == "fields" else self.reasoning
        if not hasattr(client, "complete"):
            raise ValueError("GLiFormer fields require the native unified Catalog path")
        return client

    @property
    def model(self) -> str:
        return self.fields.model

    @property
    def models(self) -> dict[Role, str]:
        return {"fields": self.fields.model, "reasoning": self.reasoning.model}

    def chats(self) -> dict[Role, Chat | GLiFormerFields]:
        return {"fields": self.fields, "reasoning": self.reasoning}


def instruction_chat(client: object) -> bool:
    from kei_exp.kie.extract.claude_code import ClaudeCodeChat
    from kei_exp.kie.extract.codex import CodexChat
    return isinstance(client, (OpenAIChat, CodexChat, ClaudeCodeChat))


def supports_source_batch(method, *clients: object) -> bool:
    """Instruction clients can choose labelled source ranges; template and native readers use literal fields."""
    return (method.reading in ("source_batch", "source_spans") and method.context == "full" and method.grounding == "semantic"
            and method.rendering is None and method.grouping is None and method.evidence_policy is None
            and all(instruction_chat(client) for client in clients))


def admitted_article(method, nodes, *clients):
    """Keep the new method's abstention rule when a route cannot verify requested derived fields."""
    if method is None or (method.reading is None and method.row_blocks is None) or supports_source_batch(method, *clients):
        return method
    from kei_exp.kie.extract.derived import derived_fields
    if supports_source_batch(method) and derived_fields(nodes):
        return method
    return method.model_copy(update={"reading": None, "row_blocks": None})


def as_router(chat: Chat | Router) -> Router:
    """One chat for every stage, or the router as it is."""
    return chat if isinstance(chat, Router) else Router(fields=chat, reasoning=chat)


def admitted_routes(options: Choice) -> dict[Role, ExtractModel]:
    """Check each PDF destination once at selection, never while replaying paid windows."""
    from kei_exp.runtime import served_model

    models = {role: resolve(key) for role, key in routes(options).items()}
    if getattr(options, "reader", None):
        for model in set(models.values()):
            if model.adapter in ("codex-cli", "claude-code"):
                continue
            if (model.adapter not in ("instruct", "openai-compatible")
                    or served_model(model.url, expected=model.repo)[2] is False):
                raise ValueError("the configured provider cannot read PDF images")
    return models


def chats_for(options: Choice) -> Router:
    """The clients a run talks to: each role goes to its routed model, one client per server."""
    models = admitted_routes(options)
    clients = {model: model.chat() for model in set(models.values())}
    return Router(fields=clients[models["fields"]], reasoning=clients[models["reasoning"]])
