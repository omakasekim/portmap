---
name: portmap
description: >
  Map listening ports, processes, containers and .env / compose links on this machine; find dead targets and port collisions; list Git worktrees and rebuildable disk use.
license: MIT
---

# portmap

Maps listening localhost ports, finds dead .env targets and port collisions, lists Git worktrees, and writes cleanup scripts for build caches.

- **Live Interactive Workbench:** https://omakasekim.github.io/portmap/
- **Repository:** https://github.com/omakasekim/portmap
- **Category:** Local Infra & Git · **Deliverable:** Node CLI + Web
- **Ecosystems:** `docker`, `git-worktree`, `dotenv`, `localhost`
- **Stack:** Node.js, React, SSE, Docker

## When to Use This Skill
Invoke `portmap` whenever the user wants to analyze, debug, simulate, or visualize workflows related to **Local Infra & Git** (docker, git-worktree, dotenv, localhost).

## Modes & Capabilities
- **Ports & .env Map**
- **Git Worktree Deck**
- **Layer Bloat & Cleanup**

## Operating Workflow
1. **Local CLI / Companion Execution:**
   ```bash
   node bin/portmap.js --json <folder>   # after npm install && npm run build
   ```
   The JSON holds `nodes`, `edges`, `conflicts`, `deadTargets`, masked `envVars` and `warnings`. Without `--json` it serves a live page on http://127.0.0.1:4322 that also covers Git worktrees and disk use.
2. **Interactive Visual Inspection:**
   The page at https://omakasekim.github.io/portmap/ cannot see the user's machine: it shows sample stacks and reads pasted `.env` or compose text. It exports SVG and a masked `.env.example`.
3. **Structured Output:**
   Summarize concrete findings, diagnostics, and copy-pasteable remediation commands concisely so the user can act immediately without manual guesswork.
