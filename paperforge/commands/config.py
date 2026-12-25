"""paperforge config — canonical configuration CLI (#142 / C0).

Eight verbs, all PFResult-shaped: list / get / set / unset / validate /
paths / init / migrate.  Exit codes: 0 success, 1 operation failure,
2 usage.  Stable error codes (config.*) drive clients, not bespoke exits.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from paperforge import __version__ as PF_VERSION
from paperforge.config import (
    ConfigError,
    ConfigSnapshot,
    ConfigValue,
    bootstrap_config,
    get_main_pdf_lock,
    get_main_pdf_locks,
    load_config,
    migrate_config,
    paths_as_strings,
    resolve_paths,
    set_config,
    set_main_pdf_lock,
    unset_config,
    unset_main_pdf_lock,
    validate_config,
)
from paperforge.core.errors import ErrorCode
from paperforge.core.result import PFError, PFResult

_USAGE_VERBS = ("list", "get", "set", "unset", "validate", "paths", "init", "migrate",
                "main-pdf-set", "main-pdf-get", "main-pdf-unset", "main-pdf-list")


def _config_error_result(command: str, exc: ConfigError) -> PFResult:
    suggestions: list[str] = []
    if exc.code == "config.not_found":
        suggestions.append("run 'paperforge config init' or 'paperforge setup'")
    if exc.code == "config.migration_required":
        suggestions.append("run 'paperforge config migrate --dry-run' to preview")
    return PFResult(
        ok=False,
        command=command,
        version=PF_VERSION,
        error=PFError(
            code=ErrorCode.VALIDATION_ERROR,
            message=exc.code,
            details={"config_code": exc.code, **dict(exc.details)},
            suggestions=suggestions,
        ),
    )


def _print_error(result: PFResult, args: Any) -> None:
    """Machine mode: exactly one PFResult JSON on stdout (success or failure);
    human mode: message on stderr. rc carries the outcome."""
    if args.json:
        print(result.to_json())
    else:
        message = result.error.message if result.error else "config error"
        print(message, file=__import__("sys").stderr)


def _field_payload(cv: ConfigValue) -> dict[str, Any]:
    return {
        "key": cv.key,
        "value": cv.value,
        "stored_value": cv.stored_value,
        "source": cv.source,
        "is_set": cv.is_set,
        "type": cv.spec.value_type,
        "default": cv.spec.default,
        "environment": cv.spec.env,
        "choices": list(cv.spec.choices),
        "writable": cv.spec.writable,
        "allow_empty": cv.spec.allow_empty,
        "vault_relative": cv.spec.vault_relative,
    }


def _snapshot_meta(snapshot: ConfigSnapshot) -> dict[str, Any]:
    return {
        "schema_version": snapshot.schema_version,
        "revision": snapshot.revision,
        "unknown_keys": list(snapshot.unknown_keys),
    }


def _ok(command: str, data: Any, warnings: list[str] | None = None) -> PFResult:
    return PFResult(ok=True, command=command, version=PF_VERSION, data=data,
                    warnings=warnings or [])


def run(args: Any) -> int:
    vault: Path = args.vault_path
    verb: str = args.config_verb

    if verb == "list":
        try:
            snapshot = load_config(vault)
        except ConfigError as exc:
            result = _config_error_result("config.list", exc)
            _print_error(result, args)
            return 1
        data = {**_snapshot_meta(snapshot),
                "fields": [_field_payload(cv) for cv in snapshot.values.values()]}
        result = _ok("config.list", data, warnings=list(snapshot.warnings))

    elif verb == "get":
        key = getattr(args, "key", None)
        if not key:
            result = PFResult(ok=False, command="config.get", version=PF_VERSION,
                              error=PFError(code=ErrorCode.VALIDATION_ERROR,
                                            message="config.usage", details={"verb": "get"}))
            _print_error(result, args)
            return 2
        try:
            snapshot = load_config(vault)
            cv = snapshot.values.get(key)
            if cv is None:
                raise ConfigError("config.unknown_key", {"key": key})
        except ConfigError as exc:
            result = _config_error_result("config.get", exc)
            _print_error(result, args)
            return 2 if exc.code == "config.unknown_key" else 1
        data = {**_snapshot_meta(snapshot), "field": _field_payload(cv)}
        result = _ok("config.get", data)

    elif verb == "set":
        key = getattr(args, "key", None)
        value = getattr(args, "value", None)
        if not key or value is None:
            result = PFResult(ok=False, command="config.set", version=PF_VERSION,
                              error=PFError(code=ErrorCode.VALIDATION_ERROR,
                                            message="config.usage", details={"verb": "set"}))
            _print_error(result, args)
            return 2
        try:
            mutation = set_config(vault, key, value)
        except ConfigError as exc:
            result = _config_error_result("config.set", exc)
            _print_error(result, args)
            return 2 if exc.code in ("config.unknown_key", "config.read_only_key", "config.secret_field") else 1
        cv = mutation.snapshot.values[key]
        data = {**_snapshot_meta(mutation.snapshot), "changed": mutation.changed,
                "field": _field_payload(cv)}
        result = _ok("config.set", data)

    elif verb == "unset":
        key = getattr(args, "key", None)
        if not key:
            result = PFResult(ok=False, command="config.unset", version=PF_VERSION,
                              error=PFError(code=ErrorCode.VALIDATION_ERROR,
                                            message="config.usage", details={"verb": "unset"}))
            _print_error(result, args)
            return 2
        try:
            mutation = unset_config(vault, key)
        except ConfigError as exc:
            result = _config_error_result("config.unset", exc)
            _print_error(result, args)
            return 2 if exc.code == "config.unknown_key" else 1
        cv = mutation.snapshot.values[key]
        data = {**_snapshot_meta(mutation.snapshot), "changed": mutation.changed,
                "field": _field_payload(cv)}
        result = _ok("config.unset", data)

    elif verb == "main-pdf-set":
        key = getattr(args, "key", None)
        locator = getattr(args, "locator", None)
        if not key or not locator:
            result = PFResult(ok=False, command="config.main-pdf-set", version=PF_VERSION,
                              error=PFError(code=ErrorCode.VALIDATION_ERROR,
                                            message="config.usage", details={"verb": "main-pdf-set"}))
            _print_error(result, args)
            return 2
        try:
            mutation = set_main_pdf_lock(vault, key, locator)
            locks = get_main_pdf_locks(vault)
        except ConfigError as exc:
            result = _config_error_result("config.main-pdf-set", exc)
            _print_error(result, args)
            return 1
        data = {**_snapshot_meta(mutation.snapshot), "changed": mutation.changed,
                "key": str(key).strip(), "locator": str(locator).strip(), "locks": locks}
        result = _ok("config.main-pdf-set", data)

    elif verb == "main-pdf-get":
        key = getattr(args, "key", None)
        if not key:
            result = PFResult(ok=False, command="config.main-pdf-get", version=PF_VERSION,
                              error=PFError(code=ErrorCode.VALIDATION_ERROR,
                                            message="config.usage", details={"verb": "main-pdf-get"}))
            _print_error(result, args)
            return 2
        try:
            locator = get_main_pdf_lock(vault, key)
        except ConfigError as exc:
            result = _config_error_result("config.main-pdf-get", exc)
            _print_error(result, args)
            return 1
        data = {"key": str(key).strip(), "locator": locator}
        result = _ok("config.main-pdf-get", data)

    elif verb == "main-pdf-unset":
        key = getattr(args, "key", None)
        if not key:
            result = PFResult(ok=False, command="config.main-pdf-unset", version=PF_VERSION,
                              error=PFError(code=ErrorCode.VALIDATION_ERROR,
                                            message="config.usage", details={"verb": "main-pdf-unset"}))
            _print_error(result, args)
            return 2
        try:
            mutation = unset_main_pdf_lock(vault, key)
            locks = get_main_pdf_locks(vault)
        except ConfigError as exc:
            result = _config_error_result("config.main-pdf-unset", exc)
            _print_error(result, args)
            return 1
        data = {**_snapshot_meta(mutation.snapshot), "changed": mutation.changed,
                "key": str(key).strip(), "locks": locks}
        result = _ok("config.main-pdf-unset", data)

    elif verb == "main-pdf-list":
        try:
            locks = get_main_pdf_locks(vault)
        except ConfigError as exc:
            result = _config_error_result("config.main-pdf-list", exc)
            _print_error(result, args)
            return 1
        data = {"locks": locks}
        result = _ok("config.main-pdf-list", data)

    elif verb == "validate":
        validation = validate_config(vault)
        data = {
            "state": validation.state,
            "revision": validation.revision,
            "errors": list(validation.errors),
            "warnings": list(validation.warnings),
            "migration": validation.migration,
        }
        is_invalid = validation.state in ("missing", "invalid", "corrupt") or bool(validation.errors)
        if is_invalid:
            err_codes = [
                str(e.get("code") or e.get("reason") or "invalid")
                for e in validation.errors
                if isinstance(e, dict)
            ]
            err_msg = (
                f"config.{validation.state}: " + ", ".join(err_codes)
                if err_codes
                else f"config.{validation.state}"
            )
            result = PFResult(
                ok=False,
                command="config.validate",
                version=PF_VERSION,
                data=data,
                error=PFError(
                    code=ErrorCode.VALIDATION_ERROR,
                    message=err_msg,
                    details=data,
                    suggestions=(
                        ["run 'paperforge config init' to initialize paperforge.json"]
                        if validation.state == "missing"
                        else ["fix or restore paperforge.json and re-run 'paperforge config validate'"]
                    ),
                ),
            )
            _print_error(result, args)
            return 1
        result = _ok("config.validate", data, warnings=list(validation.warnings))

    elif verb == "paths":
        try:
            snapshot = load_config(vault)
            paths = resolve_paths(vault, snapshot)
        except ConfigError as exc:
            result = _config_error_result("config.paths", exc)
            _print_error(result, args)
            return 1
        data = {"revision": snapshot.revision, "paths": paths_as_strings(paths)}
        result = _ok("config.paths", data)

    elif verb == "init":
        try:
            mutation = bootstrap_config(vault)
        except ConfigError as exc:
            result = _config_error_result("config.init", exc)
            _print_error(result, args)
            return 1
        data = {**_snapshot_meta(mutation.snapshot), "created": mutation.changed}
        result = _ok("config.init", data)

    elif verb == "migrate":
        try:
            mutation = migrate_config(vault, dry_run=bool(getattr(args, "dry_run", False)))
        except ConfigError as exc:
            result = _config_error_result("config.migrate", exc)
            _print_error(result, args)
            return 1
        data = {**_snapshot_meta(mutation.snapshot), "changed": mutation.changed,
                "dry_run": bool(getattr(args, "dry_run", False)),
                "warnings": list(mutation.warnings)}
        result = _ok("config.migrate", data, warnings=list(mutation.warnings))

    else:  # pragma: no cover - argparse prevents this
        result = PFResult(ok=False, command=f"config.{verb}", version=PF_VERSION,
                          error=PFError(code=ErrorCode.VALIDATION_ERROR,
                                        message="config.usage", details={"verb": verb}))
        _print_error(result, args)
        return 2

    if args.json:
        print(result.to_json())
    elif result.error:
        print(result.error.message)
    elif verb == "list":
        for field in (result.data or {}).get("fields", []):
            print(f"{field['key']} = {field['value']} ({field['source']})")
    elif verb == "get":
        field = (result.data or {}).get("field") or {}
        print(f"{field.get('key', '')} = {field.get('value', '')}")
    elif verb == "validate":
        state = (result.data or {}).get("state", "valid")
        print(f"ok ({state})")
    else:
        print("ok")
    return 0
