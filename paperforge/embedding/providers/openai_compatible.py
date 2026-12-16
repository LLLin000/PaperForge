from __future__ import annotations

import logging
from pathlib import Path

from paperforge.embedding._config import (
    get_api_dimensions,
    get_api_key,
    get_api_model,
    get_provider_type,
)
from paperforge.embedding.providers.base import EmbeddingProvider

logger = logging.getLogger(__name__)


class OpenAICompatibleProvider(EmbeddingProvider):
    def __init__(self, vault: Path):
        self._vault = vault
        provider_type = get_provider_type(vault)
        if provider_type == "requests":
            from paperforge.embedding.providers.requests_fallback import OpenAICompatibleProvider as Fallback

            self._delegate = Fallback(vault)
            return

        from paperforge.embedding._config import (
            get_effective_api_base_url,
            is_local_keyless_endpoint,
        )

        base_url = get_effective_api_base_url(vault)
        api_key = get_api_key(vault)
        if not api_key:
            if is_local_keyless_endpoint(base_url):
                api_key = "ollama"
            else:
                raise ValueError(
                    "No API key configured for embedding. "
                    "Please enter your API key in Settings -> PaperForge."
                )
        self._model = get_api_model(vault)
        self._dimensions = get_api_dimensions(vault)
        try:
            import openai
        except ImportError as exc:
            raise ImportError(
                "Optional dependency 'openai' is not installed. "
                'Install vector extras via `pip install "paperforge[vector]"` '
                "or switch vector_db_provider_type to 'requests'."
            ) from exc
        self._client = openai.OpenAI(
            api_key=api_key,
            base_url=base_url,
            timeout=30.0,
            max_retries=2,
        )
        logger.info("Embedding provider: model=%s, base_url=%s", self._model, base_url)

    def encode(self, texts: list[str]) -> list[list[float]]:
        if hasattr(self, "_delegate"):
            return self._delegate.encode(texts)
        kwargs: dict[str, object] = {"model": self._model, "input": texts}
        if self._dimensions:
            kwargs["dimensions"] = self._dimensions
        try:
            response = self._client.embeddings.create(**kwargs)
            return [d.embedding for d in response.data]
        except Exception as sdk_exc:
            # Auto-fallback to requests when an OpenAI-compatible relay rejects SDK headers/strict schema
            try:
                from paperforge.embedding.providers.requests_fallback import OpenAICompatibleProvider as Fallback

                return Fallback(self._vault).encode(texts)
            except Exception:
                raise sdk_exc

    def encode_single(self, text: str) -> list[float]:
        return self.encode([text])[0]
