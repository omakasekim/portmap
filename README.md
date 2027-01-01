# portmap

![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![Node](https://img.shields.io/badge/node-%3E%3D20-10b981.svg)
![SSE Live](https://img.shields.io/badge/updates-SSE%20live-38bdf8.svg)

> A local map of listening ports, processes, Docker containers and the links between them that `.env` and compose files describe.

## Quickstart

```bash
npm install && npm run build
node bin/portmap.js ~/my-project     # scan this machine and the .env / compose files of a folder
node bin/portmap.js --json .         # print one scan as JSON and exit
node bin/portmap.js --demo           # a sample stack with a collision and dead targets
```

Options: `--port <n>` (default 4322), `--no-open`, `--help`, `--version`. Wrong use exits with code 2, a taken port with 1. macOS and Linux; Docker is optional.

The page on GitHub Pages cannot see your machine. It shows sample data, marked as such, and can read `.env` and compose text that you paste.

## What it does

- **Ports and processes:** reads `lsof` (macOS) or `ss` (Linux), `ps` for CPU and memory, and `docker ps` if there is one. Scans never fall back to sample data: if a tool is missing, the page says so.
- **Links from `.env` and compose files:** finds references such as `localhost:8080` or `redis://localhost` (default port of the scheme), `depends_on`, and compose service names with the host port they are published on. Compose files are read with a YAML parser, including `${VAR:-default}`, port ranges and anchors. Variables inside `.env` values (`http://localhost:${API_PORT}`) are filled in from the same file or the `.env` next to it. Ports published for UDP only are not reported as dead.
- **Dead targets:** a referenced port with no visible listener is tried with a TCP connection first, because `lsof` hides processes of other users. Only a port that does not answer is called dead.
- **Collisions:** two processes on different addresses that both answer for `localhost` (for example `0.0.0.0:8080` and `127.0.0.1:8080`). Workers that share one socket are not reported.
- **Masked values:** variables with secret-like names, known token formats, credentials inside URLs and `password=` style parameters are masked before the data leaves the CLI, also in the `.env.example` export. A compose value that brings in a secret from `.env` is shown with the variable's name. This is pattern matching: read an export before you share it.
- **Stop a process:** after a confirmation the CLI sends SIGTERM, and only if that PID still listens on that port. For containers the page shows the `docker stop` command, because the listening process is Docker itself.
- **Worktrees:** lists the repository's worktrees with changed files, distance to the main branch and last commit, and writes the commands to rebase, add or remove one. The label of the remove command says what is lost: uncommitted files, ignored files such as `.env` (git deletes these without asking; folders like `node_modules` are not listed), and commits of a detached worktree that are on no branch.
- **Disk use:** measures folders that a tool can rebuild (`node_modules` next to a lock file, `target`, `.next` and others, up to five levels deep) and Docker's own report, and writes a cleanup script for the entries you tick. portmap itself deletes nothing.

## Safety

The server listens on `127.0.0.1` only. `/api/*` refuses requests whose `Host` is not a loopback name on its port (DNS rebinding), requests from other origins, and POSTs that are not JSON (CSRF). The page cannot be framed.

## Verify

```bash
npm test
npm run build
```

The built CLI runs on Node 20+. Building and testing (Vite 8, Vitest 5) needs Node 22.12 or newer. See [CHANGELOG.md](CHANGELOG.md) for release notes.
