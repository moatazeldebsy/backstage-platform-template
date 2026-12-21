import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from build_evidence import build_evidence, parse_junit, parse_trivy  # noqa: E402


def fx(name: str) -> str:
    return str(HERE / "fixtures" / name)


def test_counts_leaf_suites_only():
    # go-junit-report: a <testsuites> root whose aggregate attributes must not
    # be added on top of its children's.
    assert parse_junit([fx("nested.xml")]) == {"total": 5, "failed": 1, "skipped": 0}


def test_single_testsuite_root():
    # failures=1 errors=1: both count as failed.
    assert parse_junit([fx("flat.xml")]) == {"total": 4, "failed": 2, "skipped": 1}


def test_multiple_files_summed():
    assert parse_junit([fx("a.xml"), fx("b.xml")])["total"] == 7


def test_no_files_means_zero_tests():
    assert parse_junit([]) == {"total": 0, "failed": 0, "skipped": 0}


def test_trivy_counts_fixable_criticals():
    assert parse_trivy(fx("trivy.json")) == {
        "scanner": "trivy",
        "critical": 2,
        "high": 3,
        "criticalFixable": 1,
    }


def test_evidence_shape():
    ev = build_evidence([fx("flat.xml")], fx("trivy.json"), 70, "abc1234", "https://x/run/1")
    assert ev["schemaVersion"] == 1
    assert ev["coverageGate"] == {"threshold": 70, "status": "passed"}
    assert ev["commit"] == "abc1234" and ev["workflowRun"] == "https://x/run/1"
    assert set(ev) == {"schemaVersion", "commit", "workflowRun", "tests", "coverageGate", "imageScan"}


def test_cli_writes_evidence(tmp_path):
    out = tmp_path / "evidence.json"
    subprocess.run(
        [
            sys.executable, str(HERE.parent / "build_evidence.py"),
            "--junit-glob", str(HERE / "fixtures" / "[ab].xml"),
            "--trivy", fx("trivy.json"),
            "--coverage-threshold", "70",
            "--commit", "abc1234",
            "--workflow-run", "https://x/run/1",
            "--out", str(out),
        ],
        check=True,
    )
    ev = json.loads(out.read_text())
    assert ev["tests"] == {"total": 7, "failed": 0, "skipped": 0}
    assert ev["imageScan"]["criticalFixable"] == 1
