# ${{ values.name }}

${{ values.description }}

DeepEval evaluation suite for the `${{ values.targetAgent | default(values.name) }}` AI agent.

## Quick start

```bash
pip install -r requirements.txt
export ANTHROPIC_API_KEY=sk-ant-...

# DeepEval runner — shows pass/fail per metric with scores
deepeval test run tests/eval_agent.py -v

# Or via pytest directly
pytest tests/eval_agent.py -v
```

Reports are written to `results/report.html` and `results/report.xml`.

## Keeping evals in sync

When the agent's system prompt or tools change, update two things in `tests/conftest.py`:

1. **`SYSTEM_PROMPT`** — copy the new system message verbatim
2. **`TOOL_DEFINITIONS`** / **`TOOL_STUB_RESPONSES`** — add/remove entries to match the current tool list

## CI

The `eval.yml` workflow runs on push/PR to `tests/**`. A green check always means the
evals ran and passed:

- **No `ANTHROPIC_API_KEY` secret → the job fails** with a message saying so.
- **`EVAL_REQUIRED=false` repository variable → the job is skipped** (grey). A repo
  created by the IDP template starts this way. Add the `ANTHROPIC_API_KEY` secret,
  then delete the variable to turn the gate on.
- **Pull requests from forks are skipped**, because GitHub gives them no secrets.

The HTML report is uploaded as the `deepeval-report` artifact (retained 30 days).
