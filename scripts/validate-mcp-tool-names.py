#!/usr/bin/env python3
"""Assert MCP tool names are unique across all servers.

The AI gateway (kubernetes/ml-platform/ai-gateway.yaml) multiplexes all eight
MCP servers behind one endpoint with `prefixMode: never`, so a tool keeps the
name its own server gave it. That is deliberate: the alternative renames every
tool the moment a second target exists (`sync_app` -> `argocd_sync_app`), which
would invalidate the `toolNames:` allowlist and the tool documentation inside
the systemMessage of all nine agents in kubernetes/kagent/.

`never` is only safe while names are unique. If two servers ever expose the same
name, the gateway routes by name lookup and one of them wins silently — the
agent calls a tool and reaches the wrong server. Nothing errors.

So this is the standing guard on that assumption. If it ever fails, the choice
is to rename the colliding tool or to switch prefixMode and pay the nine-agent
migration; do not simply delete the check.

Run:  python3 scripts/validate-mcp-tool-names.py
"""

from __future__ import annotations

import re
import sys
from collections import defaultdict
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent

# Every server registers with the multi-line form:
#     server.tool(
#       'tool_name',
# `srv` is accepted too — contract-mcp-server uses a different receiver name.
TOOL_RE = re.compile(
    r"\b(?:server|srv)\.tool\(\s*['\"](?P<name>[A-Za-z0-9_]+)['\"]",
    re.DOTALL,
)


def collect() -> dict[str, set[str]]:
    """tool name -> set of servers registering it."""
    owners: dict[str, set[str]] = defaultdict(set)
    for svc in sorted((REPO / "services").glob("*-mcp-server")):
        src = svc / "src"
        if not src.is_dir():
            continue
        for path in sorted(src.rglob("*.ts")):
            # __tests__ register throwaway tools; they are not served.
            if "__tests__" in path.parts:
                continue
            for match in TOOL_RE.finditer(path.read_text(encoding="utf-8")):
                owners[match.group("name")].add(svc.name)
    return owners


AGENT_ENTITIES = REPO / "backstage" / "catalog" / "ai-agents.yaml"


def agent_tools() -> dict[str, set[str]]:
    """agent name -> tool names in its toolNames lists (kubernetes/kagent/*-agent.yaml)."""
    agents: dict[str, set[str]] = {}
    for path in sorted((REPO / "kubernetes" / "kagent").glob("*-agent.yaml")):
        text = path.read_text(encoding="utf-8")
        name = re.search(r"^  name: (\S+)", text, re.MULTILINE)
        if not name:
            continue
        tools: set[str] = set()
        for block in re.finditer(r"toolNames:\n((?:[ \t]+- .*\n)+)", text):
            tools |= set(re.findall(r"- (\S+)", block.group(1)))
        agents[name.group(1)] = tools
    return agents


def check_token_secrets() -> list[str]:
    """Each agent must send its own gateway token. bootstrap-ai.sh issues it as
    <metadata.name>-gateway-token, so any other name is a 401 or another agent's tools."""
    errors: list[str] = []
    for path in sorted((REPO / "kubernetes" / "kagent").glob("*-agent.yaml")):
        text = path.read_text(encoding="utf-8")
        name = re.search(r"^  name: (\S+)", text, re.MULTILINE)
        if not name:
            continue
        servers = len(re.findall(r"^\s+- type: McpServer\b", text, re.MULTILINE))
        secrets = re.findall(
            r"- name: Authorization\n\s+valueFrom:\n\s+type: Secret\n"
            r"\s+name: (\S+)\n\s+key: authorization\n",
            text,
        )
        want = [f"{name.group(1)}-gateway-token"] * servers
        if secrets != want:
            errors.append(f"{name.group(1)}: gateway token Secrets {secrets}, want {want}")
    return errors


def entity_mcp_deps() -> dict[str, set[str]]:
    """agent name -> component:*-mcp-server entries in its dependsOn (ai-agents.yaml)."""
    deps: dict[str, set[str]] = {}
    for doc in AGENT_ENTITIES.read_text(encoding="utf-8").split("\n---\n"):
        if "type: ai-agent" not in doc:
            continue
        name = re.search(r"^  name: (\S+)", doc, re.MULTILINE)
        if name:
            deps[name.group(1)] = set(re.findall(r"- component:(\S+-mcp-server)", doc))
    return deps


def check_agents(owners: dict[str, set[str]]) -> list[str]:
    """Every toolNames entry must exist on a server, and each agent entity's
    dependsOn must name exactly the servers that own its tools."""
    errors: list[str] = []
    entities = entity_mcp_deps()
    for agent, tools in sorted(agent_tools().items()):
        unknown = sorted(t for t in tools if t not in owners)
        if unknown:
            errors.append(f"{agent}: toolNames not registered by any MCP server: {unknown}")
        # idp-assistant has its own entity in backstage/catalog/services/idp-assistant/.
        if agent == "idp-assistant":
            continue
        if agent not in entities:
            errors.append(f"{agent}: no ai-agent entity in {AGENT_ENTITIES.relative_to(REPO)}")
            continue
        want = {srv for t in tools if t in owners for srv in owners[t]}
        if entities[agent] != want:
            errors.append(
                f"{agent}: dependsOn MCP servers {sorted(entities[agent])} "
                f"but its toolNames use {sorted(want)}"
            )
    return errors


def main() -> int:
    owners = collect()
    if not owners:
        print("No MCP tool registrations found — nothing to check.", file=sys.stderr)
        return 1

    collisions = {name: srv for name, srv in owners.items() if len(srv) > 1}
    if collisions:
        print(
            f"MCP tool name collisions ({len(collisions)}) — "
            "the gateway multiplexes with prefixMode: never, so these would "
            "route to whichever server wins the name lookup:\n",
            file=sys.stderr,
        )
        for name, servers in sorted(collisions.items()):
            print(f"  ::error::'{name}' registered by {sorted(servers)}", file=sys.stderr)
        print(
            "\nRename the tool, or change prefixMode in "
            "kubernetes/ml-platform/ai-gateway.yaml and migrate the toolNames "
            "allowlists and systemMessage text in kubernetes/kagent/.",
            file=sys.stderr,
        )
        return 1

    agent_errors = check_agents(owners)
    if agent_errors:
        print("Agent tool lists and catalog entities disagree:\n", file=sys.stderr)
        for err in agent_errors:
            print(f"  ::error::{err}", file=sys.stderr)
        print(
            f"\nFix the tool name in kubernetes/kagent/, or update the agent's "
            f"dependsOn in {AGENT_ENTITIES.relative_to(REPO)}.",
            file=sys.stderr,
        )
        return 1

    token_errors = check_token_secrets()
    if token_errors:
        print("Agents must use their own AI Gateway token (kubernetes/kagent/):\n", file=sys.stderr)
        for err in token_errors:
            print(f"  ::error::{err}", file=sys.stderr)
        return 1

    per_server: dict[str, int] = defaultdict(int)
    for servers in owners.values():
        per_server[next(iter(servers))] += 1
    summary = ", ".join(f"{s.replace('-mcp-server', '')}={n}" for s, n in sorted(per_server.items()))
    print(f"{len(owners)} MCP tools, all unique across {len(per_server)} servers ({summary}).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
