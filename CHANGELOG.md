# Changelog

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
