# ${{ values.name }}

${{ values.description }}

## Overview

DeepEval LLM evaluation suite targeting **${{ values.targetAgent }}**.

- **Owner:** ${{ values.owner }}
- **LLM Judge:** `${{ values.judgeModel }}`

## Running Evaluations

```bash
pip install -r requirements.txt
export ANTHROPIC_API_KEY=sk-ant-...
deepeval test run tests/eval_agent.py -v
```

## Metrics

| Metric | Description |
|--------|-------------|
| Answer Relevancy | Checks that responses address the input query |
| Faithfulness | Verifies responses are grounded in the retrieved context |
| Tool Correctness | Validates the agent called the right tools with valid arguments |

## CI

Evaluations run automatically on every push and pull request via GitHub Actions.
The job fails if the `ANTHROPIC_API_KEY` repository secret is missing, so a green
check always means the evals ran. A repository created by the IDP template starts
with the `EVAL_REQUIRED=false` variable, which skips the job (grey) until you add
the secret and delete the variable. Fork pull requests are skipped, because they
get no secrets.
