# dsh-matlab-online

[English](README.md) · [简体中文](README.zh-CN.md)

> Run MATLAB from a DeepSeek Harness agent — locally with **MATLAB or GNU Octave**, or inside your own **signed-in MATLAB Online** session.

![Plugin preview](docs/preview.svg)

**Status:** `v1.0.0-alpha.0` · 7 tools · backends: **Local + Online**

`DSH >= 0.2.2-rc.5` · `Node >= 22` · `Backends Local + Online` · `License MIT`

## Why this exists

Many students and researchers have a **MATLAB Online** licence but cannot install local MATLAB (several GB, activation, shared lab machines). MathWorks' official [MATLAB MCP Server](https://github.com/matlab/matlab-mcp-server) and [Agentic Toolkit](https://github.com/matlab/matlab-agentic-toolkit) **only support local MATLAB** — `shareMATLABSession()` needs a local process. Third-party projects (`matlab-mcp-python`, `octave-mcp`, …) also require a local executable.

**MATLAB Online is the official gap.** This plugin fills it, and also drives a local engine when one is available:

| Backend | Requires | Status |
|---|---|---|
| `online` | Your own MATLAB Online session + Edge started with remote debugging | Stable (real-machine verified) |
| `local` | Local MATLAB (`-batch`, R2019a+) or GNU Octave | Code + unit tests + real-subprocess fake-engine tests; **not yet run on a real local engine** |

The plugin is an independent MIT implementation: it never vendors MathWorks binaries, skills or private protocol code (see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).

## Install (DSH plugin)

### As a plugin bundle

```text
DSH → Plugins → Add plugin → select this directory
```

Or let an agent run `plugin_manager`'s `install_bundle` with the absolute path of this directory.

### Online prerequisites (the plugin never starts a browser for you)

1. Start Edge with a **separate profile** and the debugging port:

   ```powershell
   & "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" `
     --remote-debugging-port=9222 `
     --user-data-dir="$env:USERPROFILE\.dsh\edge-matlab" `
     --disable-extensions `
     https://matlab.mathworks.com
   ```

   > Since Chromium 136, the default profile ignores `--remote-debugging-port`; a dedicated `--user-data-dir` is required.

2. Sign in to MathWorks manually and click “Open MATLAB Online”; wait until the command window appears.

Keep the Edge window visible (do not minimize it): background throttling makes the Files panel and command-window updates unreliable.

### Local prerequisites

Install MATLAB or GNU Octave and make sure it is on `PATH` (or pin it with `localExecutable`). Engine discovery rules, official `matlab-mcp-server` bridging and licence notes are in **[docs/LOCAL-SETUP.md](docs/LOCAL-SETUP.md)**.

## Configuration

| Option | Default | Description |
|---|---|---|
| `backend` | `auto` | `auto` (prefer local, fall back to online) \| `online` \| `local` |
| `localEngine` | `auto` | `auto` (MATLAB → Octave) \| `matlab` \| `octave` |
| `localExecutable` | `''` | Explicit `matlab` / `octave-cli` path; used first when non-empty |
| `persistWorkspace` | `false` | Keep variables across calls (Online: MATLAB base workspace; Local: atomic `.mat` snapshot) |
| `cleanupTempScripts` | `true` | Delete one-off `dsh_code_*.m` / `dsh_readfile_*.m` helpers; never deletes `.log` files or your own `.m` files |
| `cdpPort` | `9222` | Edge DevTools Protocol port (online only) |
| `frame` | `matlab-1b` | IDE iframe origin substring (online only) |
| `timeoutSeconds` | `180` | Default per-call timeout; raise it for figure-heavy scripts |

Configuration lives in the plugin config (the same block as `cordis.patch.yml`):

```yaml
- insert:
    - id: matlab-online
      name: dsh-matlab-online
      config:
        backend: auto
        persistWorkspace: false
        cleanupTempScripts: true
        cdpPort: 9222
```

## Tools

| Tool | Parameters | Online | Local |
|---|---|---|---|
| `matlab_run` | `code`, `timeoutSeconds?`, `persistWorkspace?` | Types the code into MATLAB Online, writes the full output to a Drive `.log`, returns the tail (marker tells you when it was truncated) | Runs `matlab -batch` / `octave-cli --eval` in an isolated temp directory |
| `matlab_upload_and_run` | `main`, `files?`, `cwd?`, `timeoutSeconds?`, `persistWorkspace?` | Uploads the script + companion data, runs it with the uploaded folder as working directory; Unicode names are bridged through temporary ASCII aliases | Copies the files into a temp run directory and executes them |
| `matlab_check_code` | `code` or `path`, `timeoutSeconds?` | `checkcode` on a temporary script; returns structured `issues` (`line`, `column`, `severity`, `message`) | MATLAB `checkcode`; Octave parser-only syntax check |
| `matlab_workspace` | `timeoutSeconds?` | Lists base-workspace variable metadata (`name`, `size`, `class`, `bytes`), never matrix contents | Reports the saved `.mat` snapshot when `persistWorkspace` is on |
| `matlab_screenshot` | `figure?`, `highRes?`, `dpi?` | Default: exports each figure's canvas (device pixels). `highRes`: `exportgraphics` PNG at the requested DPI (72–600), read back through a staged copy | Reads the PNGs the local driver exported |
| `matlab_read_file` | `path`, `timeoutSeconds?` | Reads a MATLAB Drive file through the command window (checksum-verified, 256 KB limit, Unicode paths allowed) | Reads a local file directly |
| `matlab_session_status` | `deep?` | Page/login/IDE state, build hash, structure checks; `deep` adds pwd, release, toolboxes | Engine kind, path, version and official `matlab-mcp-server` detection |

Failures use stable error codes with a next-step hint (`needs-login`, `ide-closed`, `busy-timeout`, `ui-changed`, `focus-refused`, `no-figures`, `local-unavailable`, …), so an agent does not have to guess.

## Security boundaries (non-negotiable)

1. **Never touches credentials.** No password reading, no login automation, no cookie export.
2. **Never bypasses access control.** Only drives a session the user has already authorized and signed in to.
3. **No private protocols.** Only visible UI and the page's own rendering; the Online WebSocket protocol is not reverse-engineered.
4. **No hosted execution service.** This is not a “run MATLAB for you” cloud service.

## Verified on real hardware

Measured on **Edge 143 + CDP 9222 + MATLAB Online R2026b (build R427387d161)**; local backend uses a real-subprocess fake engine (no real MATLAB/Octave installed on the test machine).

| Area | Result |
|---|---|
| Fast input | `Input.insertText`: a 403-char command lands in ~5 ms and completes in ~1.0 s (vs ~6.6 s / 8.0 s with per-char typing); 116-char command 6 ms / 681 ms vs 2.9 s / 3.7 s; no lost or reordered characters |
| Helper reuse | First call after a helper version upgrade installs it in ~6.2 s; warm runs ~2.1–2.6 s (from ~5.6 s before Wave 1) |
| Output window | 300-line / single 1200-char outputs keep the `已省略前面 N 字符` marker visible via the tail log line; full `.log` verified byte-exact |
| Read-back | 480 B blocks at 0.08 s pauses: 8 KB in ~1.9–2.2 s (≈4 KB/s), 600 B log in ~2.6–4.4 s, `attempts=1`; 50 KB text in ~11.9 s |
| Cleanup | One-off scripts and read helpers are removed automatically; `.log` files stay |
| Unicode bridge | Chinese script/data names uploaded and executed (2.8 s); Chinese result file read back (3.6 s) with the original filename and identical bytes |
| High-res screenshots | 300 dpi report PNG: **~1965×1575** (depends on figure size), ~91 KB, ~31 s for one figure (4 figures ~188 s); staged temp files cleaned |
| Workspace | `persistWorkspace` reads variables across calls; isolation is kept when disabled; `matlab_workspace` leaves no `ans`/`i`/`p`/`r` pollution |
| Session status | `deep` probe returns pwd `/MATLAB Drive`, release `R2026b`, version `26.2`, Signal/Control toolboxes available |

## Documentation

- **[docs/DESIGN.md](docs/DESIGN.md)** — architecture, tool surface, error model, security, roadmap
- **[docs/FINDINGS.md](docs/FINDINGS.md)** — measured facts about the MATLAB Online page structure and CDP behaviour (including Wave 0–3 pitfalls)
- **[docs/LOCAL-SETUP.md](docs/LOCAL-SETUP.md)** — local engine installation/discovery, official `matlab-mcp-server` bridging, local vs online differences
- **[docs/PUBLISHING.md](docs/PUBLISHING.md)** — how the plugin is distributed through DSH indexes
- **[docs/PRIOR-ART.md](docs/PRIOR-ART.md)** — official and third-party prior art
- **[docs/DETAIL.md](docs/DETAIL.md)** / **[docs/DETAIL.zh.md](docs/DETAIL.zh.md)** — plugin store detail pages
- **[CHANGELOG.md](CHANGELOG.md)** · **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)**

## Disclaimer

This project is **not affiliated with or endorsed by MathWorks**. MATLAB is a trademark of The MathWorks, Inc. Many licence agreements prohibit automated access to the service; **confirm that your licence and your institution's rules allow this before use.** The author accepts no responsibility for account, licence or data consequences.

## License

[MIT](LICENSE)
