# Changelog

## 0.3.1 - 2027-01-02

### Security
- A secret from `.env` was shown in clear when a compose file passed it on under a harmless name (`PGX: ${DB_PASSWORD}`). The page, `--json` and the `.env.example` export now show `${DB_PASSWORD}` instead.
- More secrets are masked: names such as `DB_PW`, `PGPASS`, `AWS_CREDS` and `MNEMONIC`, Azure `AccountKey=` strings, and tokens of Hugging Face, SendGrid, Shopify, DigitalOcean, Linear, Square, Google OAuth, Slack apps and age.

### Fixed
- Worktrees: the remove command was labelled "git refuses if it has changes". Git does not refuse for ignored files: it deletes an `.env` that exists only in that worktree, and leaves commits of a detached worktree on no branch. The label now names both before you copy the command, and says when a worktree is locked.
- Worktrees: new files were not seen when git is set up with `status.showUntrackedFiles=no`, so a worktree with unsaved work was called clean.
- Disk use: files that Cargo links twice inside `target` were left out, so most of a Rust build folder was missing from the figure, or the folder from the list. Files that pnpm shares with its store still do not count.
- Ports published for UDP (`8125:8125/udp`, `protocol: udp`) were taken for TCP and their references called dead.
- `http://localhost:${API_PORT}` in a `.env` file was not recognised as a reference, and a default that holds another variable (`${A:-${B:-x}}`) was left as it stood.

## 0.3.0 - 2026-12-24

### Security
- A request for `//`, which any website could trigger, crashed the CLI. It now answers 400, and no failing request ends the process.
- Secrets shown in clear text are now masked: private keys that span lines (their last line was even listed as a variable name), tokens in `https://token@host`, database passwords that contain `/`, `?` or `#`, `?api_key=` and `Password=` parameters, `*_PASS` variables, webhook addresses and known token formats. A 7-character secret used to show 5 of its characters.
- A numeric password after a user called `postgres` or `redis` was reported as a port number.
- Stopping a process now needs its port and works only while that PID listens on it. Before, any PID could be sent. Docker's own process is refused.

### Fixed
- A live scan that found nothing showed the sample stack as if it were yours. The worktree and disk views always showed sample data. Both now show this machine, or say that they show a sample.
- Pasted `git worktree list` output was shown with invented facts ("clean tree", "last active 3h ago", 0 ahead). They are now "unknown".
- "Auto-Resolve" and "Boot Listener" claimed to repair a live machine without doing anything. They are now called simulations and exist only for sample data.
- Ports owned by another user were called dead. The port is now tried first.
- Workers that share a socket were reported as a collision.
- Compose files with other indentation, inline lists, comments, variables, ranges, or named `compose.yaml` were misread or ignored; `ports: ["5432"]` was taken for host port 5432; numbers such as `MAX_CONNECTIONS: 1000` were taken for ports.
- A folder called `a` was linked to every process with an "a" in its name.
- `ss` output lost addresses and processes; the CPU figure was lost in locales with a decimal comma.
- A taken port, a missing browser opener, and a named pipe called `.env.*` crashed or blocked the CLI. Unknown options and folders were ignored.
- SVG export was not valid XML when a name contained `<` or `&`.
- Pasted text was replaced by the next live scan after 2.5 seconds.
- The branch builder turned `release/1.2` into `release/1-2`; "Remove Worktree Safely" offered `--force`; the sample command for `target/debug` did not clean it.

### Added
- `--json`, `--help` and `--version`.
- Live worktree and disk views, `depends_on` links, default ports of URL schemes.

### Changed
- New dependency `yaml` for compose files (page JS 195 kB to 300 kB, 95 kB compressed).

## 0.2.0 - 2026-12-22

### Fixed
- `.env` masking: URLs with an empty user (`redis://:password@host`) were shown in full, and a password containing an unencoded `@` was only partly masked. Both are now masked up to the last `@` of the authority.
- docker-compose `environment:` mapping entries (`KEY: value`) whose value contained `=` were split at the `=`, producing a garbage key and losing the port reference. The separator now follows the syntax (`- KEY=value` list or `KEY: value` mapping).
- Live scans recorded every nested file as plain `.env`, so `.env.example` export merged `api/.env` and `worker/.env` into one section. Paths are now relative to the scan root.
- Worktree Deck commands wrapped paths in double quotes without escaping, so a path with `"` or `$(...)` broke out of the quotes when pasted into a shell. Paths are now single-quoted; a branch name can no longer start with `-`.
- The Layer Bloat batch script put advice text (e.g. "Use multi-stage Dockerfile ...") on lines bash would run as commands. Advice-only steps are now `# MANUAL:` comments.
- `--port` accepted values like `99999` or `80.5` and then crashed on listen; it now exits with a clear error unless given an integer from 1 to 65535.
- Static file serving checked the client folder with a plain string prefix; it now requires a path separator after the folder.

### Changed
- Toolchain: Vite 5 (implicit, via Vitest) -> Vite 8 as a direct dependency, @vitejs/plugin-react 4 -> 6, Vitest 2 -> 5, esbuild 0.24 -> 0.28. `npm audit`: 6 findings (3 critical) -> 0. Client build 1.96 s -> 0.31 s; JS 203.51 -> 195.05 kB, CSS 19.66 -> 17.90 kB.
- Pages workflow uses Node 24.
- Tests: 14 -> 23.

## 0.1.0

- First release: CLI and live topology visualizer for listening ports, processes, Docker containers and `.env` / docker-compose service links, with a loopback-only, CSRF-guarded local API.
