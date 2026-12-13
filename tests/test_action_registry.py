"""Action registry, runner, and CLI tests (#163 / T2, #145)."""

from __future__ import annotations

import io
import json
import sys
from pathlib import Path

import pytest

from paperforge.actions.registry import (
    ACTION_REGISTRY,
    NON_REGISTRY_ACTIONS,
    classify_action_id,
    emit_next_action,
    validate_action_vocabulary,
    validate_registry,
)
from paperforge.actions.runner import (
    ActionError,
    descriptor_for,
    hydrate_from_registry,
    run_action,
)
from paperforge.actions.types import (
    ActionContext,
    ActionIntent,
    ActionRequest,
    ActionSpec,
    AllScope,
    PapersScope,
    PreflightResult,
)
from paperforge.core.errors import ErrorCode
from paperforge.core.result import PFError, PFResult
from tests.conftest import canonical_test_config


def _ctx(tmp_path: Path) -> ActionContext:
    vault = tmp_path / "vault"
    vault.mkdir(parents=True, exist_ok=True)
    canonical_test_config(vault, system_dir="99_System")
    return ActionContext(vault=vault, config={"system_dir": "99_System"}, paths={})


def _ok_result() -> PFResult:
    return PFResult(ok=True, command="action run", version="test", data={"done": True})


def _spec(action_id: str, **overrides) -> ActionSpec:
    defaults = dict(
        action_id=action_id,
        label_code=f"action.{action_id}",
        description_code=f"action.{action_id}.description",
        handler=lambda ctx, req: _ok_result(),
        preflight=lambda ctx, req: PreflightResult(
            availability="available",
            availability_reason_code="action.available",
            availability_reason="ok",
        ),
        scope_kinds=("all",),
        cost="local",
        impact="mutating",
        confirmation="none",
        automatic=True,
        interruptible=True,
        execution_mode="result",
    )
    defaults.update(overrides)
    return ActionSpec(**defaults)


@pytest.fixture
def _registry(monkeypatch):
    """A test-only action registered for the duration of the test."""
    added: list[str] = []

    def _register(spec: ActionSpec) -> str:
        ACTION_REGISTRY[spec.action_id] = spec  # type: ignore[index]
        added.append(spec.action_id)
        return spec.action_id

    yield _register
    for action_id in added:
        del ACTION_REGISTRY[action_id]  # type: ignore[arg-type]


# ── registry invariants ───────────────────────────────────────────────────

PROBE_ACTION_IDS = frozenset(
    {
        "foundation.setup",
        "foundation.update_python",
        "foundation.update",
        "installation.probe",
        "help.probe",
        "help.restore",
        "library.setup",
        "library.configure",
        "library.sync",
        "library.probe",
        "memory.probe",
        "memory.build",
        "memory.rebuild",
        "memory.restore_backup",
        "memory.install_vector_deps",
        "embed.build",
        "embed.resume",
        "ocr.setup",
        "ocr.enable",
        "ocr.probe",
        "ocr.run",
        "ocr.rebuild_derived",
        "ocr.diagnose",
        "ocr.report_issue",
        "ocr.configure",
    }
)


def _assert_probe_action_vocabulary() -> None:
    """Every action id probe can advertise has an execution owner."""
    executable = set(ACTION_REGISTRY) | set(NON_REGISTRY_ACTIONS)
    assert executable >= PROBE_ACTION_IDS
    assert validate_action_vocabulary() == []
    for action_id in PROBE_ACTION_IDS:
        assert classify_action_id(action_id) in {"registry", "non_registry"}


class TestActionVocabulary:
    def test_probe_action_ids_are_registered_or_explicitly_non_registry(self) -> None:
        _assert_probe_action_vocabulary()

    def test_unknown_probe_action_is_rejected_at_construction(self) -> None:
        with pytest.raises(ValueError, match="neither registered nor"):
            from paperforge.probes.envelope import build_action_primary

            build_action_primary(
                action_id="not-a-real-probe-action",
                verb="run",
                label="Broken",
            )



class TestRegistryInvariants:
    def test_builtin_registry_is_valid(self) -> None:
        assert validate_registry() == []
        assert set(ACTION_REGISTRY) == {
            "memory.build", "memory.rebuild", "embed.resume", "embed.build", "ocr.run",
            "ocr.rebuild_derived", "index.run", "foundation.update", "foundation.repair", "library.prune",
        }

    def test_memory_builds_are_explicit_vector_mutations(self) -> None:
        """#225: the shared builder can invalidate vectors, so neither
        memory action may be automatic or confirmation-free."""
        for action_id in ("memory.build", "memory.rebuild"):
            spec = ACTION_REGISTRY[action_id]
            assert spec.impact == "destructive"
            assert spec.confirmation == "required"
            assert spec.automatic is False

    def test_id_contract_enforced(self) -> None:
        from paperforge.actions.types import require_action_id

        require_action_id("memory.build")
        require_action_id("memory.build.extra")  # multi-segment ids are legal
        with pytest.raises(ValueError):
            require_action_id("Memory.build")
        with pytest.raises(ValueError):
            require_action_id("memory")
        with pytest.raises(ValueError):
            require_action_id("memory..build")

    def test_remote_possible_requires_confirmation_and_not_automatic(self) -> None:
        problems = validate_registry({
            "test.remote": _spec("test.remote", cost="remote_possible", confirmation="none", automatic=False),
        })
        assert any("remote_possible requires confirmation" in p for p in problems)
        problems = validate_registry({
            "test.remote2": _spec("test.remote2", cost="remote_possible", confirmation="required", automatic=True),
        })
        assert any("remote_possible cannot be automatic" in p for p in problems)

    def test_destructive_requires_confirmation_and_not_automatic(self) -> None:
        problems = validate_registry({
            "test.destructive": _spec("test.destructive", impact="destructive", confirmation="none"),
        })
        assert any("destructive requires confirmation" in p for p in problems)
        problems = validate_registry({
            "test.destructive2": _spec("test.destructive2", impact="destructive", confirmation="required", automatic=True),
        })
        assert any("destructive cannot be automatic" in p for p in problems)

    def test_unknown_scope_kind_rejected(self) -> None:
        problems = validate_registry({
            "test.scope": _spec("test.scope", scope_kinds=("all", "bogus")),
        })
        assert any("unknown scope kinds" in p for p in problems)

    def test_no_command_or_argv_anywhere(self) -> None:
        """#145: no descriptor, spec, or wire value carries command/argv."""
        for spec in ACTION_REGISTRY.values():
            assert not hasattr(spec, "command")
            assert not hasattr(spec, "argv")
            assert not hasattr(spec, "cmd")

    def test_papers_scope_registration_matches_seams(self) -> None:
        # T3/T4: both memory.build and embed.resume gained papers scope.
        assert set(ACTION_REGISTRY["memory.build"].scope_kinds) == {"all", "papers"}
        assert set(ACTION_REGISTRY["embed.resume"].scope_kinds) == {"all", "papers"}

    def test_execution_mode_invariants(self) -> None:
        """T2 / ADR 0003: Every action explicitly declares execution_mode."""
        streaming = {
            "foundation.update", "embed.resume", "embed.build", "ocr.run", "ocr.rebuild_derived",
        }
        result_only = {
            "foundation.repair", "memory.build", "memory.rebuild", "library.prune",
        }
        for action_id, spec in ACTION_REGISTRY.items():
            assert hasattr(spec, "execution_mode"), f"{action_id} missing execution_mode"
            assert spec.execution_mode in ("result", "stream")
            if action_id in streaming:
                assert spec.execution_mode == "stream", f"{action_id} must be stream"
            if action_id in result_only:
                assert spec.execution_mode == "result", f"{action_id} must be result"

    def test_invalid_execution_mode_rejected(self) -> None:
        problems = validate_registry({
            "test.invalid": _spec("test.invalid", execution_mode="unknown"),
        })
        assert any("invalid execution_mode" in p for p in problems)


# ── runner pipeline ────────────────────────────────────────────────────────

class TestRunnerPipeline:
    def test_unknown_action_fails_closed(self, tmp_path: Path) -> None:
        with pytest.raises(ActionError) as exc:
            run_action(ActionRequest("nope.nope", AllScope()), _ctx(tmp_path))
        assert exc.value.code == ErrorCode.ACTION_UNKNOWN.value
        assert exc.value.exit_code == 2

    def test_scope_validation(self, tmp_path: Path, _registry) -> None:
        _registry(_spec("test.scopecheck", scope_kinds=("all",)))
        with pytest.raises(ActionError) as exc:
            run_action(ActionRequest("test.scopecheck", PapersScope(("K1",))), _ctx(tmp_path))
        assert exc.value.code == ErrorCode.ACTION_SCOPE_INVALID.value
        assert exc.value.exit_code == 2

    def test_unavailable_preflight_blocks(self, tmp_path: Path, _registry) -> None:
        def busy_preflight(ctx, req):
            return PreflightResult(
                availability="busy",
                availability_reason_code="vector.build_in_progress",
                availability_reason="busy now",
            )

        _registry(_spec("test.busy", preflight=busy_preflight))
        with pytest.raises(ActionError) as exc:
            run_action(ActionRequest("test.busy", AllScope()), _ctx(tmp_path))
        assert exc.value.code == ErrorCode.ACTION_BUSY.value
        assert exc.value.exit_code == 1

    def test_confirmation_required_without_confirm(self, tmp_path: Path, _registry) -> None:
        _registry(_spec("test.confirm", confirmation="required", automatic=False, cost="remote_possible"))
        with pytest.raises(ActionError) as exc:
            run_action(ActionRequest("test.confirm", AllScope()), _ctx(tmp_path))
        assert exc.value.code == ErrorCode.ACTION_CONFIRMATION_REQUIRED.value
        assert exc.value.exit_code == 3
        # #163 corrective: exit 3 carries the CURRENT action descriptor.
        data = exc.value.data
        assert isinstance(data, dict)
        assert data["action_id"] == "test.confirm"
        assert data["confirmation"] == "required"
        assert data["availability"] == "available"
        assert "preservation_facts" in data and "replacement_facts" in data
        assert "command" not in data and "argv" not in data

    def test_confirm_mismatch_is_invalid_request(self, tmp_path: Path, _registry) -> None:
        _registry(_spec("test.confirm", confirmation="required", automatic=False, cost="remote_possible"))
        with pytest.raises(ActionError) as exc:
            run_action(
                ActionRequest("test.confirm", AllScope()),
                _ctx(tmp_path),
                confirmed_action_id="other.action",
            )
        assert exc.value.code == ErrorCode.ACTION_INVALID_REQUEST.value
        assert exc.value.exit_code == 2

    def test_confirmation_never_bypasses_availability(self, tmp_path: Path, _registry) -> None:
        def unavailable(ctx, req):
            return PreflightResult(
                availability="unavailable",
                availability_reason_code="action.config_missing",
                availability_reason="no config",
            )

        _registry(_spec("test.gate", preflight=unavailable, confirmation="required", automatic=False, cost="remote_possible"))
        with pytest.raises(ActionError) as exc:
            run_action(
                ActionRequest("test.gate", AllScope()),
                _ctx(tmp_path),
                confirmed_action_id="test.gate",
            )
        assert exc.value.code == ErrorCode.ACTION_UNAVAILABLE.value  # preflight first

    def test_successful_dispatch_returns_handler_result(self, tmp_path: Path, _registry) -> None:
        called: list[str] = []

        def handler(ctx, req):
            called.append(req.action_id)
            return _ok_result()

        _registry(_spec("test.ok", handler=handler))
        result = run_action(ActionRequest("test.ok", AllScope()), _ctx(tmp_path))
        assert result.ok and called == ["test.ok"]

    def test_next_actions_returned_unchanged(self, tmp_path: Path, _registry) -> None:
        """T2 ships --follow none: the root handler's next_actions pass
        through untouched (the follow-up chain is T6 scope)."""
        def handler(ctx, req):
            result = _ok_result()
            result.next_actions = [
                emit_next_action(
                    ActionIntent("embed.resume", AllScope(), "vector.pending", "pending")
                ).to_dict()
            ]
            return result

        _registry(_spec("test.emits", handler=handler))
        result = run_action(ActionRequest("test.emits", AllScope()), _ctx(tmp_path))
        assert result.ok
        assert [n["action_id"] for n in result.next_actions] == ["embed.resume"]
        # v1 wire fields are intact (automatic/cost/impact/confirmation/reason)
        item = result.next_actions[0]
        assert item["automatic"] is False
        assert item["cost"] == "remote_possible"
        assert item["confirmation"] == "required"
        assert item["reason"] == "pending"
        assert "dedupe_key" not in item
        assert "follow_up_execution" not in (result.data or {})

    def test_handler_exceptions_become_structured_errors(self, tmp_path: Path, _registry) -> None:
        """#163 corrective: a dispatched action always yields exactly one
        PFResult — handler exceptions convert at the runner boundary, never
        a traceback."""
        def handler(ctx, req):
            raise RuntimeError("domain boom")

        _registry(_spec("test.boom", handler=handler))
        result = run_action(ActionRequest("test.boom", AllScope()), _ctx(tmp_path))
        assert result.ok is False
        assert result.error is not None
        assert result.error.code.value == "INTERNAL_ERROR"
        assert "domain boom" in result.error.message

    def test_handler_keyboard_interrupt_propagates_to_cancellation(self, tmp_path: Path, _registry) -> None:
        """#137: KeyboardInterrupt is NOT folded into a structured error —
        it propagates to the CLI's rc130 cancellation path."""
        def handler(ctx, req):
            raise KeyboardInterrupt("cancelled")

        _registry(_spec("test.cancel", handler=handler))
        with pytest.raises(KeyboardInterrupt):
            run_action(ActionRequest("test.cancel", AllScope()), _ctx(tmp_path))

    def test_non_mapping_handler_data_rejected(self, tmp_path: Path, _registry) -> None:
        """#145 Rev3: PFResult.data must be a mapping or None."""
        def handler(ctx, req):
            return PFResult(ok=True, command="action run", version="t", data="not-a-mapping")

        _registry(_spec("test.baddata", handler=handler))
        result = run_action(ActionRequest("test.baddata", AllScope()), _ctx(tmp_path))
        assert result.ok is False
        assert "non-mapping data" in (result.error.message if result.error else "")

    def test_non_pfresult_handler_return_rejected(self, tmp_path: Path, _registry) -> None:
        def handler(ctx, req):
            return {"ok": True}  # type: ignore[return-value]

        _registry(_spec("test.badreturn", handler=handler))
        result = run_action(ActionRequest("test.badreturn", AllScope()), _ctx(tmp_path))
        assert result.ok is False
        assert "not PFResult" in (result.error.message if result.error else "")


    def test_descriptor_carries_execution_mode(self, tmp_path: Path, _registry) -> None:
        spec = _spec("test.mode", execution_mode="stream")
        _registry(spec)
        context = _ctx(tmp_path)
        request = ActionRequest("test.mode", AllScope())
        preflight = spec.preflight(context, request)
        desc = descriptor_for(spec, request, preflight)
        assert desc["execution_mode"] == "stream"

        intent = ActionIntent("test.mode", AllScope(), "test", "test")
        hydrated = hydrate_from_registry(intent)
        assert hydrated["execution_mode"] == "stream"

# ── follow-up chain ────────────────────────────────────────────────────────

class TestContext:
    def test_build_context_from_single_snapshot(self, tmp_path: Path) -> None:
        """#163 corrective: config values and paths derive from ONE config
        snapshot — the context is a frozen invocation view (C0 seam)."""
        from paperforge.actions.runner import build_context

        vault = tmp_path / "vault"
        vault.mkdir(parents=True)
        canonical_test_config(vault, system_dir="99_System")
        ctx = build_context(vault)
        assert ctx.config.get("system_dir") == "99_System"
        assert str(ctx.paths.get("ocr", "")) == str(vault / "99_System" / "PaperForge" / "ocr")

    def test_build_context_fails_closed_without_config(self, tmp_path: Path) -> None:
        from paperforge.actions.runner import build_context

        vault = tmp_path / "novault"
        ctx = build_context(vault)
        assert ctx.config == {}
        assert ctx.paths == {}


class TestDescriptorWire:
    def test_descriptor_has_no_command_or_argv(self) -> None:
        from paperforge.actions.registry import ACTION_REGISTRY
        from paperforge.actions.types import ActionRequest, AllScope, PreflightResult

        for spec in ACTION_REGISTRY.values():
            descriptor = descriptor_for(
                spec,
                ActionRequest(spec.action_id, AllScope()),
                PreflightResult("available", "action.available", "ok"),
            )
            for forbidden in ("command", "cmd", "argv", "shell", "executable"):
                assert forbidden not in descriptor, forbidden
                assert not any(forbidden in str(v) for v in descriptor.values())

    def test_hydrate_from_registry_matches_wire_shape(self) -> None:
        wire = hydrate_from_registry(
            ActionIntent("memory.build", AllScope(), "library.changed", "Library changed")
        )
        assert wire["action_id"] == "memory.build"
        assert wire["automatic"] is False
        assert wire["cost"] == "local"
        assert wire["impact"] == "destructive"
        assert wire["confirmation"] == "required"
        assert wire["reason"] == "Library changed"
        assert wire["execution_mode"] == "result"
        assert "command" not in wire

    def test_emit_unknown_action_fails_closed(self) -> None:
        with pytest.raises(KeyError):
            emit_next_action(ActionIntent("nope.nope", AllScope(), "t", "why"))


# ── CLI exit codes ─────────────────────────────────────────────────────────

def _run_cli(*argv: str) -> tuple[int, dict]:
    from paperforge.cli import main

    old_in, old_out = sys.stdin, sys.stdout
    buf = io.StringIO()
    sys.stdout = buf
    try:
        rc = main(list(argv))
    finally:
        sys.stdin, sys.stdout = old_in, old_out
    text = buf.getvalue().strip()
    if not text:
        return rc, {}
    lines = [line.strip() for line in text.split("\n") if line.strip()]
    if len(lines) > 1 and lines[0].startswith('{"schema_version":'):
        # #137 NDJSON stream: return the result payload of the terminal event
        terminal_ev = json.loads(lines[-1])
        res = terminal_ev.get("result")
        if isinstance(res, dict):
            return rc, res
        return rc, terminal_ev
    return rc, json.loads(text)

def _run_cli_raw(*argv: str) -> tuple[int, str]:
    from paperforge.cli import main

    old_in, old_out = sys.stdin, sys.stdout
    buf = io.StringIO()
    sys.stdout = buf
    try:
        rc = main(list(argv))
    finally:
        sys.stdin, sys.stdout = old_in, old_out
    return rc, buf.getvalue()


class TestMachineModeWireParity:
    """Group 1 & Group 3 parity contract verification:
    Every action's declared execution_mode matches its wire format.
    - result actions: emit exactly one line of PFResult JSON.
    - stream actions: emit a valid #137 NDJSON stream (start, ..., terminal) with NO trailing PFResult.
    """

    @pytest.mark.parametrize("action_id", [
        "foundation.repair", "memory.build", "memory.rebuild", "library.prune"
    ])
    def test_result_action_wire_format(self, tmp_path: Path, action_id: str) -> None:
        vault = tmp_path / "vault"
        vault.mkdir(parents=True, exist_ok=True)
        canonical_test_config(vault)
        rc, raw = _run_cli_raw("--vault", str(vault), "action", "run", action_id, "--json")
        # Result wire format is a single JSON document (PFResult), NOT an NDJSON stream
        parsed = json.loads(raw)
        assert isinstance(parsed, dict)
        assert "command" in parsed
        assert "version" in parsed
        assert "ok" in parsed
        assert "event" not in parsed, f"{action_id} result must not be an NDJSON event"

    @pytest.mark.parametrize("action_id", [
        "foundation.update", "embed.resume", "embed.build", "ocr.run", "ocr.rebuild_derived"
    ])
    def test_stream_action_wire_format(self, tmp_path: Path, action_id: str) -> None:
        vault = tmp_path / "vault"
        vault.mkdir(parents=True, exist_ok=True)
        canonical_test_config(vault)
        rc, raw = _run_cli_raw("--vault", str(vault), "action", "run", action_id, "--json")
        lines = [line.strip() for line in raw.strip().split("\n") if line.strip()]
        assert len(lines) >= 2, f"{action_id} stream must emit at least start and terminal, got: {lines}"
        events = [json.loads(line) for line in lines]
        assert events[0]["event"] == "start"
        assert events[0]["schema_version"] == 1
        assert events[0]["operation"] == action_id
        assert events[-1]["event"] in ("result", "error", "cancelled")
        assert events[-1]["schema_version"] == 1
        assert events[-1]["operation"] == action_id
        for ev in events:
            assert "schema_version" in ev
            assert "event" in ev


class TestOcrActionStreamWire:
    """Ticket 04: real action CLI streams worker progress and cancellation."""

    def test_rebuild_stream_emits_worker_progress_and_item_result(
        self, tmp_path: Path, monkeypatch
    ) -> None:
        from paperforge.worker import ocr_rebuild

        vault = tmp_path / "vault"
        vault.mkdir(parents=True, exist_ok=True)
        canonical_test_config(vault)

        # Data conditions for an explicit rebuild candidate: canonical
        # index entry + raw/source_metadata/structured artifacts and a
        # stale meta, so collect produces a real candidate row (the
        # handler no longer trusts bare keys with no evidence).
        from paperforge.worker._utils import pipeline_paths
        from paperforge.worker.asset_index import build_envelope, get_index_path

        (vault / "pdfs").mkdir(parents=True, exist_ok=True)
        (vault / "pdfs" / "K1.pdf").write_bytes(b"%PDF-1.4 stub")
        pdir = pipeline_paths(vault)["ocr"] / "K1"
        (pdir / "canonical").mkdir(parents=True, exist_ok=True)
        (pdir / "canonical" / "blocks.raw.jsonl").write_text('{"text": "x"}\n', encoding="utf-8")
        (pdir / "structure").mkdir(parents=True, exist_ok=True)
        (pdir / "structure" / "blocks.structured.jsonl").write_text('{"text": "x"}\n', encoding="utf-8")
        (pdir / "raw").mkdir(parents=True, exist_ok=True)
        (pdir / "raw" / "source_metadata.json").write_text('{"title": "K1"}', encoding="utf-8")
        (pdir / "meta.json").write_text(
            json.dumps({
                "zotero_key": "K1", "ocr_status": "done",
                "ocr_pipeline_version": "0.0.0", "derived_stale": True,
            }),
            encoding="utf-8",
        )
        index_path = get_index_path(vault)
        index_path.parent.mkdir(parents=True, exist_ok=True)
        index_path.write_text(
            json.dumps(build_envelope([{
                "zotero_key": "K1", "title": "Paper K1",
                "has_pdf": True, "pdf_path": "pdfs/K1.pdf",
            }])),
            encoding="utf-8",
        )

        def _fake_rebuild(_vault: Path, keys: list[str], **kwargs: object) -> dict:
            callback = kwargs["on_progress"]
            assert callable(callback)
            callback(keys[0], {"key": keys[0], "status": "ok"})
            return {
                "success_keys": list(keys),
                "failed_keys": [],
                "skipped": [],
                "results": [{"key": keys[0], "status": "ok"}],
                "rebuild_count": len(keys),
            }

        monkeypatch.setattr(ocr_rebuild, "run_derived_rebuild_for_keys", _fake_rebuild)
        rc, raw = _run_cli_raw(
            "--vault",
            str(vault),
            "action",
            "run",
            "ocr.rebuild_derived",
            "--scope",
            "papers",
            "--key",
            "K1",
            "--json",
        )
        events = [json.loads(line) for line in raw.splitlines() if line.strip()]

        assert rc == 0
        assert [event["event"] for event in events] == [
            "start",
            "phase",
            "progress",
            "item_result",
            "result",
        ]
        assert events[1]["phase"] == "render"
        assert events[2]["item_id"] == "K1"
        assert events[3]["status"] == "ok"
        assert events[-1]["result"]["data"]["rebuilt"] == ["K1"]




class TestEmbedActionStreamWire:
    """Ticket 05: embed.build and embed.resume stream worker progress and cancellation."""

    def test_embed_build_cancel_pending_before_the_prepare_settles_at_once(
        self, tmp_path: Path, monkeypatch, caplog
    ) -> None:
        """#330: a stop already pending must not run the prepare step.

        The prepare (substrate assessment, candidate recovery, the vec0 import
        behind them) has no safe point, so a pending token is settled before the
        lock is taken and before anything else in the build runs.
        """
        import logging

        from paperforge.services import embedding

        vault = tmp_path / "vault"
        vault.mkdir(parents=True, exist_ok=True)
        canonical_test_config(vault)
        monkeypatch.setenv("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT", "test-token")

        sink: dict = {}
        caplog.set_level(logging.INFO, logger="paperforge.services.embedding")
        rc = embedding.run_embedding_build(
            vault,
            [{"zotero_key": "K1"}],
            force=True,
            json=True,
            stop_check=lambda: True,
            emit_events=False,
            result_sink=sink,
        )

        assert rc == 130
        result = sink["result"]
        assert result.ok is False
        assert "cancel" in str(result.error).lower()
        # The early settle fired rather than a per-paper safe point: the prepare
        # step, which has none, never ran.
        assert "before the prepare step" in caplog.text

    def test_embed_build_stream_emits_worker_progress_and_item_result(
        self, tmp_path: Path, monkeypatch
    ) -> None:
        from paperforge.services import embedding

        vault = tmp_path / "vault"
        vault.mkdir(parents=True, exist_ok=True)
        canonical_test_config(vault)
        monkeypatch.setenv("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT", "test-token")

        def _fake_run_embedding_build(_vault: Path, items: list[dict], **kwargs: object) -> int:
            on_progress = kwargs.get("on_progress")
            on_item_result = kwargs.get("on_item_result")
            result_sink = kwargs.get("result_sink")
            assert callable(on_progress)
            assert callable(on_item_result)
            assert isinstance(result_sink, dict)
            on_progress(1, 1, "K1")
            on_item_result("K1", "succeeded")
            result_sink["result"] = PFResult(
                ok=True,
                command="action run",
                version="1.0.0",
                data={"papers_embedded": 1, "chunks_embedded": 5},
            )
            return 0

        monkeypatch.setattr(embedding, "run_embedding_build", _fake_run_embedding_build)
        rc, raw = _run_cli_raw(
            "--vault",
            str(vault),
            "action",
            "run",
            "embed.build",
            "--confirm",
            "embed.build",
            "--json",
        )
        events = [json.loads(line) for line in raw.splitlines() if line.strip()]

        assert rc == 0
        assert [event["event"] for event in events] == [
            "start",
            "phase",
            "phase",
            "progress",
            "paper_settled",
            "item_result",
            "result",
        ]
        # #334: the second phase names the prepare step, so a stall there is readable.
        assert events[1]["phase"] == "embedding"
        assert events[2]["phase"] == "preparing"
        assert events[3]["item_id"] == "K1"
        assert events[4]["outcome"] == "succeeded"
        assert events[5]["status"] == "succeeded"
        assert events[-1]["result"]["data"]["papers_embedded"] == 1

    def test_embed_resume_stream_emits_worker_progress(
        self, tmp_path: Path, monkeypatch
    ) -> None:
        from paperforge.services import embedding

        vault = tmp_path / "vault"
        vault.mkdir(parents=True, exist_ok=True)
        canonical_test_config(vault)
        monkeypatch.setenv("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT", "test-token")

        called: dict[str, object] = {}

        def _fake_run_embedding_build(
            _vault: Path, items: list[dict], *, keys=None, resume=False, force=False, **kwargs: object
        ) -> int:
            called["keys"] = keys
            called["resume"] = resume
            called["force"] = force
            on_progress = kwargs.get("on_progress")
            on_item_result = kwargs.get("on_item_result")
            assert callable(on_progress)
            assert callable(on_item_result)
            on_progress(1, 1, "K1")
            on_item_result("K1", "succeeded")
            result_sink = kwargs.get("result_sink")
            if isinstance(result_sink, dict):
                result_sink["result"] = PFResult(
                    ok=True,
                    command="action run",
                    version="1.0.0",
                    data={"papers_embedded": 1},
                )
            return 0

        monkeypatch.setattr(embedding, "run_embedding_build", _fake_run_embedding_build)
        rc, raw = _run_cli_raw(
            "--vault",
            str(vault),
            "action",
            "run",
            "embed.resume",
            "--scope",
            "papers",
            "--key",
            "K1",
            "--confirm",
            "embed.resume",
            "--json",
        )
        events = [json.loads(line) for line in raw.splitlines() if line.strip()]

        assert rc == 0
        assert called["keys"] == ["K1"]
        assert called["resume"] is True
        assert called["force"] is False
        assert [event["event"] for event in events] == [
            "start",
            "phase",
            "phase",
            "progress",
            "paper_settled",
            "item_result",
            "result",
        ]
        assert events[2]["phase"] == "preparing"
        assert events[3]["item_id"] == "K1"
        assert events[4]["key"] == "K1"
        assert events[-1]["result"]["data"]["papers_embedded"] == 1

    def test_embed_stream_stop_reaches_worker_and_returns_cancelled(
        self, tmp_path: Path, monkeypatch
    ) -> None:
        import time

        from paperforge.services import embedding

        vault = tmp_path / "vault"
        vault.mkdir(parents=True, exist_ok=True)
        canonical_test_config(vault)
        monkeypatch.setenv("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT", "test-token")
        monkeypatch.setattr(sys, "stdin", io.StringIO("PAPERFORGE_STOP\n"))
        observed: dict[str, object] = {}

        def _fake_run_embedding_build(
            _vault: Path,
            items: list[dict],
            *,
            keys=None,
            force=False,
            resume=False,
            json=False,
            stop_check=None,
            on_progress=None,
            on_item_result=None,
            emit_events=True,
            result_sink=None,
        ) -> int:
            observed["stop_check"] = stop_check
            if stop_check is None or on_progress is None or on_item_result is None:
                raise AssertionError("action handler did not wire execution hooks")
            on_progress(1, 1, "K1")
            on_item_result("K1", "running")
            deadline = time.monotonic() + 2
            while not stop_check():
                if time.monotonic() >= deadline:
                    raise AssertionError("worker never observed PAPERFORGE_STOP")
                time.sleep(0.001)
            if result_sink is not None:
                result_sink["result"] = PFResult(
                    ok=False,
                    command="action run",
                    version="1.0.0",
                    error=PFError(code=ErrorCode.ACTION_CANCELLED, message="Embed build cancelled"),
                    data={"exit_code": 130},
                )
            return 130

        monkeypatch.setattr(embedding, "run_embedding_build", _fake_run_embedding_build)
        rc, raw = _run_cli_raw(
            "--vault",
            str(vault),
            "action",
            "run",
            "embed.build",
            "--confirm",
            "embed.build",
            "--json",
        )
        events = [json.loads(line) for line in raw.splitlines() if line.strip()]
        assert rc == 130
        assert observed["stop_check"] is not None
        assert [event["event"] for event in events] == [
            "start",
            "phase",
            "phase",
            "progress",
            "paper_settled",
            "item_result",
            "cancelled",
        ]
        assert events[-1]["result"]["error"]["code"] == "action.cancelled"
    def test_embed_resume_real_service_stream_is_clean_ndjson(
        self, tmp_path: Path, monkeypatch
    ) -> None:
        """Ticket 05: run real embedding build without mocking, assert clean NDJSON."""
        from tests.test_lineage import _make_vault

        vault = _make_vault(tmp_path, keys=("K1",))
        import sqlite3

        import sqlite_vec

        from paperforge.embedding.builder import (
            get_body_units_for_embedding,
            get_object_units_for_embedding,
            prepare_payloads_for_entry,
        )
        from paperforge.embedding._config import get_api_model, get_effective_api_base_url
        from paperforge.memory.db import get_memory_db_path
        from paperforge.retrieval.manifest import (
            RETRIEVAL_POLICY_VERSION,
            compute_body_units_hash,
            compute_object_units_hash,
        )

        b_units = get_body_units_for_embedding(vault, "K1")
        b_hash = compute_body_units_hash(b_units)
        o_units = get_object_units_for_embedding(vault, "K1")
        o_hash = compute_object_units_hash(o_units)
        payloads = prepare_payloads_for_entry(vault, "K1", bool(b_units), bool(o_units), b_units, o_units)
        conn = sqlite3.connect(str(get_memory_db_path(vault)))
        conn.enable_load_extension(True)
        sqlite_vec.load(conn)
        conn.execute("CREATE VIRTUAL TABLE IF NOT EXISTS vec_body USING vec0(embedding float[1536])")
        conn.execute("CREATE VIRTUAL TABLE IF NOT EXISTS vec_objects USING vec0(embedding float[1536])")
        conn.execute("CREATE VIRTUAL TABLE IF NOT EXISTS vec_fulltext USING vec0(embedding float[1536])")
        conn.execute("INSERT OR REPLACE INTO build_state (key, value) VALUES ('model', ?)", (get_api_model(vault),))
        conn.execute(
            "INSERT OR REPLACE INTO build_state (key, value) VALUES ('vector_provider_endpoint', ?)",
            (get_effective_api_base_url(vault),),
        )
        conn.execute("INSERT OR REPLACE INTO build_state (key, value) VALUES ('vector_identity_version', '1')")
        conn.execute("INSERT OR REPLACE INTO build_state (key, value) VALUES ('vector_dimension', '1536')")
        for pl in payloads:
            if pl.collection_name == "paperforge_body":
                for idx_i, (uid, txt) in enumerate(zip(pl.ids, pl.texts)):
                    cur_b = conn.execute("INSERT INTO vec_body(embedding) VALUES (?)", (json.dumps([0.1] * 1536),))
                    conn.execute(
                        "INSERT OR REPLACE INTO vec_body_meta (rowid, paper_id, chunk_index, unit_id, text, body_units_hash, retrieval_policy_version) VALUES (?, 'K1', ?, ?, ?, ?, ?)",
                        (cur_b.lastrowid, idx_i, uid, txt, b_hash, RETRIEVAL_POLICY_VERSION),
                    )
            elif pl.collection_name == "paperforge_objects":
                for idx_i, (uid, txt) in enumerate(zip(pl.ids, pl.texts)):
                    cur_o = conn.execute("INSERT INTO vec_objects(embedding) VALUES (?)", (json.dumps([0.1] * 1536),))
                    conn.execute(
                        "INSERT OR REPLACE INTO vec_objects_meta (rowid, paper_id, chunk_index, unit_id, text, object_units_hash, retrieval_policy_version) VALUES (?, 'K1', ?, ?, ?, ?, ?)",
                        (cur_o.lastrowid, idx_i, uid, txt, o_hash, RETRIEVAL_POLICY_VERSION),
                    )
        conn.commit()
        conn.close()
        monkeypatch.setenv("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT", "test-token")
        rc, raw = _run_cli_raw(
            "--vault",
            str(vault),
            "action",
            "run",
            "embed.resume",
            "--scope",
            "papers",
            "--key",
            "K1",
            "--confirm",
            "embed.resume",
            "--json",
        )

        assert rc == 0, f"rc={rc}, raw={raw}"
        lines = [line for line in raw.splitlines() if line.strip()]
        assert len(lines) >= 3
        events = []
        for line in lines:
            assert not line.startswith("EMBED_PROGRESS:"), f"Leaked legacy progress token: {line}"
            ev = json.loads(line)  # Every single line must be valid JSON
            assert ev.get("schema_version") == 1
            events.append(ev)

        terminal_events = [ev for ev in events if ev.get("event") in ("result", "error", "cancelled")]
        assert len(terminal_events) == 1
        assert terminal_events[0]["event"] == "result"
        assert terminal_events[0]["operation"] == "embed.resume"

        # Assert noop settlement consistency:
        # progress current must be 1, paper_settled outcome must be noop,
        # item_result status must be noop, and papers_skipped must be 1.
        progress_events = [e for e in events if e.get("event") == "progress"]
        assert len(progress_events) >= 1
        assert progress_events[-1]["current"] == 1
        assert progress_events[-1]["total"] == 1
        assert progress_events[-1]["item_id"] == "K1"

        settled_events = [e for e in events if e.get("event") == "paper_settled"]
        assert len(settled_events) == 1
        assert settled_events[0]["key"] == "K1"
        assert settled_events[0]["outcome"] == "noop"

        item_events = [e for e in events if e.get("event") == "item_result"]
        assert len(item_events) == 1
        assert item_events[0]["item_id"] == "K1"
        assert item_events[0]["status"] == "noop"

        data = terminal_events[0]["result"]["data"]
        assert data.get("papers_skipped") == 1


class TestCliExitCodes:
    def test_list(self, tmp_path: Path) -> None:
        rc, payload = _run_cli("--vault", str(tmp_path), "action", "list", "--json")
        assert rc == 0
        actions = payload["data"]["actions"]
        ids = [a["action_id"] for a in actions]
        assert ids == ["embed.build", "embed.resume", "foundation.repair", "foundation.update",
                "index.run", "library.prune", "memory.build", "memory.rebuild", "ocr.rebuild_derived", "ocr.run"]
        for a in actions:
            assert a["execution_mode"] in ("result", "stream")
            if a["action_id"] in ("embed.build", "embed.resume", "foundation.update", "index.run", "ocr.run", "ocr.rebuild_derived"):
                assert a["execution_mode"] == "stream"
            else:
                assert a["execution_mode"] == "result"

    def test_describe_includes_execution_mode(self, tmp_path: Path) -> None:
        canonical_test_config(tmp_path)
        rc, payload = _run_cli("--vault", str(tmp_path), "action", "describe", "ocr.run", "--json")
        assert rc == 0
        assert payload["data"]["execution_mode"] == "stream"

        rc2, payload2 = _run_cli("--vault", str(tmp_path), "action", "describe", "memory.build", "--json")
        assert rc2 == 0
        assert payload2["data"]["execution_mode"] == "result"

    def test_probe_primary_action_includes_execution_mode(self) -> None:
        from paperforge.probes.envelope import build_action_primary

        act_stream = build_action_primary(action_id="ocr.rebuild_derived", verb="rebuild_derived", label="Rebuild")
        assert act_stream["execution_mode"] == "stream"

        act_result = build_action_primary(action_id="memory.build", verb="build", label="Build")
        assert act_result["execution_mode"] == "result"

        act_setup = build_action_primary(action_id="foundation.setup", verb="setup", label="Setup")
        assert act_setup["execution_mode"] == "stream"
    def test_describe_unknown_is_exit_2(self, tmp_path: Path) -> None:
        rc, payload = _run_cli("--vault", str(tmp_path), "action", "describe", "nope.nope", "--json")
        assert rc == 2
        assert payload["error"]["code"] == "action.unknown"

    def test_run_unknown_is_exit_2(self, tmp_path: Path) -> None:
        rc, payload = _run_cli("--vault", str(tmp_path), "action", "run", "nope.nope", "--json")
        assert rc == 2
        assert payload["error"]["code"] == "action.unknown"

    def test_run_papers_scope_unknown_key_is_exit_2(self, tmp_path: Path) -> None:
        """T3: memory.build accepts papers scope; unknown keys are an invalid
        scope (exit 2) rejected by preflight (index must exist first)."""
        from tests.test_memory_build_scoped import _entry, _make_vault, _write_index

        vault = _make_vault(tmp_path)
        _write_index(vault, [_entry("A", "Paper A")])
        rc, payload = _run_cli(
            "--vault", str(vault), "action", "run", "memory.build",
            "--scope", "papers", "--key", "ZZZ", "--json",
        )
        assert rc == 2
        assert payload["error"]["code"] == "action.scope_invalid"

    def test_run_unavailable_preflight_is_exit_1(self, tmp_path: Path) -> None:
        # embed.resume without a credential -> preflight unavailable -> rc1,
        # with the precise reason code preserved in the payload data.
        rc, payload = _run_cli("--vault", str(tmp_path), "action", "run", "embed.resume", "--json")
        assert rc == 1
        assert payload["error"]["code"] == "action.unavailable"
        assert payload["data"]["availability_reason_code"] == "credential.missing"

    def test_scoped_resume_incompatible_substrate_is_unavailable(
        self, tmp_path: Path, monkeypatch,
    ) -> None:
        """#166 P0-1: a papers-scoped resume on a GLOBAL substrate defect
        (model changed) must be preflight-unavailable (substrate), so the
        runner never attempts a build that would fail fast in run_build."""
        from tests.test_lineage import _make_vault

        monkeypatch.setenv("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT", "t")
        vault = _make_vault(tmp_path)
        from paperforge.config import set_config

        set_config(vault, "vector_db_api_model", "text-embedding-3-large")
        rc, payload = _run_cli(
            "--vault", str(vault), "action", "run", "embed.resume",
            "--scope", "papers", "--key", "KEY1", "--json",
        )
        assert rc == 1
        assert payload["error"]["code"] == "action.unavailable"
        assert payload["data"]["availability_reason_code"] == "vector.substrate_incompatible"

    def test_confirmation_required_cli_exit_3_with_descriptor(self, tmp_path: Path, monkeypatch) -> None:
        """#163 acceptance: without --confirm, a confirmation-required action
        exits 3 and the payload data IS the current action descriptor."""
        monkeypatch.setenv("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT", "test-token")
        rc, payload = _run_cli("--vault", str(tmp_path), "action", "run", "embed.resume", "--json")
        assert rc == 3
        assert payload["error"]["code"] == "action.confirmation_required"
        data = payload["data"]
        assert data["action_id"] == "embed.resume"
        assert data["scope"] == {"kind": "all"}
        assert data["availability"] == "available"
        assert data["cost"] == "remote_possible"
        assert data["impact"] == "mutating"
        assert data["confirmation"] == "required"
        assert data["preservation_facts"] and data["replacement_facts"]
        assert "command" not in data and "argv" not in data

    def test_confirmed_dispatch_executes(self, tmp_path: Path, monkeypatch) -> None:
        """--confirm with the exact id executes; the embed handler runs to
        its structured result (missing index -> error rc1 in this vault)."""
        monkeypatch.setenv("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT", "test-token")
        rc, payload = _run_cli(
            "--vault", str(tmp_path), "action", "run", "embed.resume",
            "--confirm", "embed.resume", "--json",
        )
        # Dispatched: rc is 0 or 1 (structured result), never 2/3.
        assert rc in (0, 1)
        assert "error" in payload or payload["ok"] is True

    def test_follow_auto_never_bypasses_root_confirmation(self, tmp_path: Path, monkeypatch) -> None:
        """#167 P0-1: --follow auto must NOT change the explicit root
        contract — a remote root without --confirm is rc3 + descriptor,
        exactly as with --follow none."""
        monkeypatch.setenv("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT", "test-token")
        rc, payload = _run_cli(
            "--vault", str(tmp_path), "action", "run", "embed.resume",
            "--follow", "auto", "--json",
        )
        assert rc == 3
        assert payload["error"]["code"] == "action.confirmation_required"
        assert payload["data"]["action_id"] == "embed.resume"

    def test_follow_auto_wrong_confirm_is_rc2(self, tmp_path: Path, monkeypatch) -> None:
        """#167 P0-1: wrong --confirm id stays rc2 under --follow auto."""
        monkeypatch.setenv("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT", "test-token")
        rc, payload = _run_cli(
            "--vault", str(tmp_path), "action", "run", "embed.resume",
            "--follow", "auto", "--confirm", "memory.build", "--json",
        )
        assert rc == 2
        assert payload["error"]["code"] == "action.invalid_request" 

    def test_memory_build_handler_emits_no_followups(self, tmp_path: Path, monkeypatch) -> None:
        """#167 P0-3: handlers never hardcode follow-ups — the memory.build
        handler's result carries ZERO next_actions; reconcile is the single
        producer (the chain derives the next layer)."""
        from paperforge.actions.registry import ACTION_REGISTRY
        from paperforge.actions.runner import build_context
        from paperforge.actions.types import ActionRequest, AllScope
        from tests.conftest import canonical_test_config

        vault = tmp_path / "vault"
        vault.mkdir()
        canonical_test_config(vault, system_dir="99_System")
        context = build_context(vault)
        request = ActionRequest(action_id="memory.build", scope=AllScope())
        preflight = ACTION_REGISTRY["memory.build"].preflight(context, request)
        assert preflight.availability != "unavailable" or preflight.availability_reason_code in (
            "action.config_missing", "action.library_index_missing",
        )
        # Preflight unavailable here (no index) — verify the SOURCE contract
        # instead: the handler body must not emit embed.resume.
        import inspect

        src = inspect.getsource(ACTION_REGISTRY["memory.build"].handler)
        assert "embed.resume" not in src
        assert "next_actions" not in src.replace("PFResult", "").replace("result =", "") or "result.next_actions" not in src

    def test_cancelled_dispatch_is_rc130(self, tmp_path: Path) -> None:
        """#137: a cancelled dispatch reports a cancelled terminal, never rc1."""
        from paperforge.commands.action import run as action_run

        args = type("A", (), {
            "action_verb": "run",
            "action_id": "memory.build",
            "scope": "all",
            "key": [],
            "confirm": None,
            "follow": "none",
            "json": True,
            "vault_path": tmp_path,
        })()
        import unittest.mock as mock

        with mock.patch("paperforge.commands.action.run_dispatch", side_effect=KeyboardInterrupt("cancelled")):
            rc = action_run(args)  # type: ignore[arg-type]
        assert rc == 130


class TestFoundationRepairPolicy174:
    """#174 P1-1: foundation.repair's registry policy must match its REAL
    side effects (may pip install vector extras + republish the pointer)
    — remote_possible/mutating/required, never local/read_only/automatic."""

    def test_foundation_repair_descriptor_is_truthful(self) -> None:
        from paperforge.actions.registry import ACTION_REGISTRY

        spec = ACTION_REGISTRY["foundation.repair"]
        assert spec.cost == "remote_possible"
        assert spec.impact == "mutating"
        assert spec.confirmation == "required"
        assert spec.automatic is False

    def test_foundation_repair_requires_confirmation_exit_3(self, tmp_path: Path, monkeypatch) -> None:
        """Without --confirm a confirmation-required action exits 3 with the
        CURRENT descriptor — the caller must explicitly authorize a pip
        install + pointer republish."""
        monkeypatch.setattr(
            "paperforge.runtime_pointer.read_pointer",
            lambda: {
                "python_path": "C:/Python/python.exe",
                "environment_root": "C:/Python",
                "paperforge_version": "1.5.15",
            },
        )
        rc, payload = _run_cli(
            "--vault", str(tmp_path), "action", "run", "foundation.repair", "--json"
        )
        assert rc == 3
        assert payload["error"]["code"] == "action.confirmation_required"
        data = payload["data"]
        assert data["action_id"] == "foundation.repair"
        assert data["cost"] == "remote_possible"
        assert data["impact"] == "mutating"

    def test_foundation_update_unavailable_without_pointer(self, tmp_path: Path, monkeypatch) -> None:
        """#174 pass-2: update is post-bootstrap — no pointer → unavailable,
        symmetric with repair."""
        monkeypatch.setattr(
            "paperforge.runtime_pointer.read_pointer", lambda: None
        )
        rc, payload = _run_cli(
            "--vault", str(tmp_path), "action", "run", "foundation.update", "--json"
        )
        assert rc == 1
        assert payload["data"]["availability_reason_code"] == "pointer.missing"

    def test_foundation_repair_unavailable_without_pointer(self, tmp_path: Path, monkeypatch) -> None:
        """Preflight fails closed: no published pointer → the handler cannot
        succeed → unavailable (not a green light for a doomed run)."""
        monkeypatch.setattr(
            "paperforge.runtime_pointer.read_pointer", lambda: None
        )
        rc, payload = _run_cli(
            "--vault", str(tmp_path), "action", "run", "foundation.repair", "--json"
        )
        assert rc == 1
        assert payload["data"]["availability_reason_code"] == "pointer.missing"


class TestProbeActionVocabulary223:
    """#223: every action the Probe emits is declared, and a declared
    non-registry action's verb matches its declaration.

    The Probe produces every clickable action in the app through one builder
    (`build_action_primary`). This sweep reads those emission sites and checks
    each ``(action_id, verb)`` pair against the two authorities — ACTION_REGISTRY
    and NON_REGISTRY_ACTIONS — so a declared-but-mis-emitted pair (the
    ``library.setup`` + ``set_config`` case) fails here instead of reaching a
    user as a wrong or dead dispatch.
    """

    def test_every_probe_emission_matches_its_declaration(self) -> None:
        import ast
        import re

        probe_dir = Path("paperforge/probes")
        emissions: list[tuple[str, int, str, str]] = []
        for probe_path in sorted(probe_dir.glob("*.py")):
            source = probe_path.read_text(encoding="utf-8")
            for node in ast.walk(ast.parse(source)):
                if not (
                    isinstance(node, ast.Call)
                    and isinstance(node.func, ast.Name)
                    and node.func.id == "build_action_primary"
                ):
                    continue
                kwargs = {kw.arg: kw.value for kw in node.keywords}
                action_id = getattr(kwargs.get("action_id"), "value", None)
                verb = getattr(kwargs.get("verb"), "value", None)
                if isinstance(action_id, str) and isinstance(verb, str):
                    emissions.append((probe_path.name, node.lineno, action_id, verb))

        assert len(emissions) > 30, (
            "the emission sweep lost its target — did build_action_primary move "
            f"or get wrapped? found {len(emissions)} literal emissions"
        )

        problems: list[str] = []
        for source_name, lineno, action_id, verb in emissions:
            try:
                kind = classify_action_id(action_id)
            except Exception as exc:  # noqa: BLE001 — the declaration IS the check
                problems.append(f"{source_name}:{lineno}: {action_id} is undeclared ({exc})")
                continue
            if kind != "non_registry":
                if action_id not in ACTION_REGISTRY:
                    problems.append(f"{source_name}:{lineno}: {action_id} is neither registered nor declared")
                continue
            declared = NON_REGISTRY_ACTIONS[action_id]
            match = re.search(r"\(verb '([^']+)'\)", declared)
            if match is None:
                problems.append(f"{source_name}:{lineno}: {action_id} declaration names no verb")
            elif match.group(1) != verb:
                problems.append(
                    f"{source_name}:{lineno}: {action_id} emits verb {verb!r} but the "
                    f"declaration says {match.group(1)!r}"
                )
        assert not problems, "\n".join(problems)


def test_library_prune_impact_is_destructive() -> None:
    """PF-SEC-012: library.prune deletes vault/DB artifacts and must carry destructive impact."""
    spec = ACTION_REGISTRY["library.prune"]
    assert spec.impact == "destructive"
