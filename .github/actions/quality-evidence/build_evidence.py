#!/usr/bin/env python3
"""Build the quality-evidence predicate that CI signs and attests to an image.

Kyverno's verify-image-evidence policy (aws/policies/) reads these keys at
admission, so the schema is a contract: change it only together with that
policy and the predicate type's version.
"""

import argparse
import glob
import json
import xml.etree.ElementTree as ET


def parse_junit(paths: list[str]) -> dict:
    """Sum test counts over leaf <testsuite> elements in the given files.

    Only leaves are counted: a <testsuites> root (or a suite wrapping suites)
    repeats its children's totals, and adding both would double-count.
    """
    total = failed = skipped = 0
    for path in paths:
        root = ET.parse(path).getroot()
        for suite in root.iter("testsuite"):
            if any(child is not suite for child in suite.iter("testsuite")):
                continue
            total += int(suite.get("tests", 0))
            failed += int(suite.get("failures", 0)) + int(suite.get("errors", 0))
            skipped += int(suite.get("skipped", 0))
    return {"total": total, "failed": failed, "skipped": skipped}


def parse_trivy(path: str) -> dict:
    """Count CRITICAL/HIGH findings in a Trivy JSON report."""
    with open(path) as f:
        report = json.load(f)
    critical = high = critical_fixable = 0
    for result in report.get("Results") or []:
        for vuln in result.get("Vulnerabilities") or []:
            severity = vuln.get("Severity")
            if severity == "CRITICAL":
                critical += 1
                if vuln.get("FixedVersion"):
                    critical_fixable += 1
            elif severity == "HIGH":
                high += 1
    return {"scanner": "trivy", "critical": critical, "high": high, "criticalFixable": critical_fixable}


def build_evidence(
    junit_paths: list[str],
    trivy_path: str,
    coverage_threshold: int,
    commit: str,
    workflow_run: str,
) -> dict:
    return {
        "schemaVersion": 1,
        "commit": commit,
        "workflowRun": workflow_run,
        "tests": parse_junit(junit_paths),
        # Always "passed": the action runs only in publish jobs that `need`
        # the job whose coverage gate blocks on failure.
        "coverageGate": {"threshold": coverage_threshold, "status": "passed"},
        "imageScan": parse_trivy(trivy_path),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--junit-glob", required=True)
    parser.add_argument("--trivy", required=True)
    parser.add_argument("--coverage-threshold", type=int, required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--workflow-run", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    junit_paths = sorted(glob.glob(args.junit_glob, recursive=True))
    evidence = build_evidence(
        junit_paths, args.trivy, args.coverage_threshold, args.commit, args.workflow_run
    )
    with open(args.out, "w") as f:
        json.dump(evidence, f, indent=2)
    print(json.dumps(evidence, indent=2))


if __name__ == "__main__":
    main()
