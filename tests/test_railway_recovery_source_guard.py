"""BR-W02 / PR #204: prove recovery identity fails closed before source access."""
from pathlib import Path
import subprocess
import textwrap

import unittest
from unittest.mock import patch

from scripts import validate_zero_cost_runtime as validator


ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/railway-turso-rescue.yml"

CANONICAL = {
    "RAILWAY_PROJECT_ID": "54914617-2d60-488d-a144-9492082c5b9d",
    "RAILWAY_ENVIRONMENT_ID": "a05b761c-d332-4cda-abd7-5b55cdf08867",
    "RAILWAY_POSTGRES_SERVICE_ID": "e1412e0a-6153-489c-b042-2de37635bc78",
    "RAILWAY_VOLUME_ID": "8c85b856-4358-49a8-82f9-8e8bdd648f07",
    "POSTGRES_SUPERUSER": "postgres",
    "BRAIN_DATABASE": "railway",
}


def _guard() -> str:
    workflow = WORKFLOW.read_text(encoding="utf-8")
    marker = "      - name: Fail closed on non-canonical recovery source"
    secret = "      - name: Require Railway rescue secret"
    assert marker in workflow, "canonical recovery guard missing"
    assert workflow.index(marker) < workflow.index(secret)
    assert workflow.index(marker) < workflow.index("secrets.RAILWAY_TOKEN")
    step = workflow.split(marker, 1)[1].split("      - name:", 1)[0]
    return textwrap.dedent(step.split("        run: |\n", 1)[1])


def _run_guard(env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["bash", "-c", _guard()],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


class RecoverySourceGuardTest(unittest.TestCase):
    def test_canonical_recovery_identity_is_accepted(self) -> None:
        self.assertEqual(_run_guard(CANONICAL).returncode, 0)

    def test_recovery_rejects_invalid_or_missing_identity(self) -> None:
        for field in CANONICAL:
            for value in ("", "unexpected", None):
                with self.subTest(field=field, value=value):
                    env = dict(CANONICAL)
                    if value is None:
                        del env[field]
                    else:
                        env[field] = value
                    self.assertNotEqual(_run_guard(env).returncode, 0)

    def test_rescue_policy_rejects_host_deployment_commands(self) -> None:
        workflow = WORKFLOW.read_text(encoding="utf-8")
        validator.validate_rescue_workflow()
        for command in ("railway up", "railway deploy", "railway redeploy", "fly deploy"):
            with self.subTest(command=command):
                with patch.object(validator, "read", return_value=workflow + "\n" + command):
                    with self.assertRaisesRegex(SystemExit, "forbidden paid/destructive command"):
                        validator.validate_rescue_workflow()
