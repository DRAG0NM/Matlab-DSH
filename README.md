<p align="center">
  <img src="docs/images/banner.svg" alt="Matlab-DSH — Dual-backend MATLAB &amp; Octave automation for DeepSeek Harness" width="100%">
</p>

# Matlab-DSH

Many students and researchers only hold a MATLAB Online license and cannot install a multi-gigabyte desktop MATLAB, while official MCP bridges require a local process. Matlab-DSH bridges both backends for DeepSeek Harness agents: run scripts, inspect checkcode diagnostics, preserve workspace state, export 300 dpi figures, and pull back files from your signed-in MATLAB Online session or local MATLAB / GNU Octave.

<p align="center">
  <b>English</b> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img alt="DeepSeek Harness" src="https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.5-0f766e?style=flat-square&labelColor=0f172a">
  <img alt="Node.js" src="https://img.shields.io/badge/Node-%3E%3D22-0f766e?style=flat-square&labelColor=0f172a">
  <img alt="Backends" src="https://img.shields.io/badge/Backends-Local%20%2B%20Online-1d4ed8?style=flat-square&labelColor=0f172a">
  <img alt="License" src="https://img.shields.io/badge/License-MIT-0f766e?style=flat-square&labelColor=0f172a">
</p>

## Features

Many students and researchers hold a **MATLAB Online** license on machines where installing a multi-gigabyte desktop MATLAB is impractical — shared lab PCs, thin laptops, or restricted accounts. MathWorks' official [MATLAB MCP Server](https://github.com/matlab/matlab-mcp-server) and [Agentic Toolkit](https://github.com/matlab/matlab-agentic-toolkit) only target local desktop installations (`shareMATLABSession()` requires a local process), and third-party bridges (`matlab-mcp-python`, `octave-mcp`, …) likewise require a local binary.

**Matlab-DSH** (`@drag0nm/matlab-dsh`) solves this across both environments:

- **Direct MATLAB Online execution**: runs inside your own signed-in browser session over Edge DevTools with **~5 ms** full-command injection (403-char command ~1.0 s end-to-end vs ~8.0 s per-character typing) and **~2.1–2.6 s** warm execution.
- **Full artifact & figure loop**: **~75 ms** live canvas screenshots or **72–600 dpi** publication-grade PNG exports (`exportgraphics` at 300 dpi, ~1965×1575), **~4 KB/s** checksum-verified Drive readback, and transparent Unicode support for Chinese scripts, data files, and paths.
- **Code quality & stateful workflows**: structured `checkcode` pre-flight diagnostics (`matlab_check_code`), opt-in cross-call state retention (`persistWorkspace`), and non-intrusive variable metadata queries (`matlab_workspace`).

| Backend | Target runtime | Capabilities |
|---|---|---|
| `online` | Signed-in MATLAB Online session + Edge remote debugging (`9222`) | Full 7-tool loop; end-to-end verified on MATLAB Online R2026b (`R427387d161`) |
| `local` | Local MATLAB (`-batch`, R2019a+) or GNU Octave (`octave-cli --eval`) | Dual-backend routing, process-tree cancellation cleanup, PNG figure export & atomic `.mat` workspace snapshots |

An independent MIT implementation — it never vendors MathWorks binaries, skills, or private protocol code (see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).

## Quick start

```powershell
dsh plugin --profile web add @drag0nm/matlab-dsh
```

Restart the profile (for example `dsh web`) after installing.

### Option 1: DSH Custom Plugin Index

This repository ships a ready-to-host DSH plugin index (`site/index.json`). Once GitHub Pages is enabled on your fork or the upstream repository:

1. In DSH, open **Plugins → Experimental Plugins → Custom Plugin Index**.
2. Open **Discover → Add Index Source** and enter the published index URL (upstream target after Pages is enabled: `https://drag0nm.github.io/Matlab-DSH/index.json`, see [docs/PUBLISHING.md](docs/PUBLISHING.md)).
3. Install `@drag0nm/matlab-dsh` from the catalog.

### Option 2: Install from Git checkout (local bundle)

```powershell
git clone https://github.com/DRAG0NM/Matlab-DSH.git
cd Matlab-DSH
npm install
npm run build
```

Then in DSH: **Plugins → Add plugin → select this directory** (or ask an agent to call `plugin_manager`'s `install_bundle` with the repository path).

### Online prerequisites (the plugin never launches or logs in to a browser for you)

1. Launch Edge with a **dedicated profile** and remote debugging enabled:

   ```powershell
   & "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" `
     --remote-debugging-port=9222 `
     --user-data-dir="$env:USERPROFILE\.dsh\edge-matlab" `
     --disable-extensions `
     https://matlab.mathworks.com
   ```

   > Since Chromium 136, the default Edge profile ignores `--remote-debugging-port`; a separate `--user-data-dir` is required.

2. Sign in to MathWorks manually and click **Open MATLAB Online** until the command window is ready.

Keep the Edge window visible (not minimized) so browser background throttling does not stall panel updates.

### Local prerequisites

Install MATLAB (`R2019a+` for `-batch`) or GNU Octave on `PATH`, or point `localExecutable` to its binary. Engine discovery rules, official `matlab-mcp-server` bridging, license notes, and current local-engine validation status are documented in **[docs/LOCAL-SETUP.md](docs/LOCAL-SETUP.md)**.

## Configuration

| Option | Default | Description |
|---|---|---|
| `backend` | `auto` | `auto` (prefer local, fall back to online) \| `online` \| `local` |
| `localEngine` | `auto` | `auto` (MATLAB → Octave) \| `matlab` \| `octave` |
| `localExecutable` | `''` | Explicit `matlab` or `octave-cli` binary path; checked first when set |
| `persistWorkspace` | `false` | Preserve variables across calls (Online: MATLAB base workspace; Local: atomic `.mat` snapshot) |
| `cleanupTempScripts` | `true` | Automatically remove temporary execution and file-transfer helpers; keeps `.log` outputs and all user `.m` files |
| `cdpPort` | `9222` | Edge DevTools Protocol port (online backend) |
| `frame` | `matlab-1b` | IDE iframe origin substring (online backend) |
| `timeoutSeconds` | `180` | Default per-call timeout; increase for heavy plots or long simulations |

Example plugin config (`cordis.patch.yml` format):

```yaml
- insert:
    - id: matlab
      name: '@drag0nm/matlab-dsh'
      config:
        backend: auto
        persistWorkspace: false
        cleanupTempScripts: true
        cdpPort: 9222
```

## Tools

| Tool | Parameters | Online | Local |
|---|---|---|---|
| `matlab_run` | `code`, `timeoutSeconds?`, `persistWorkspace?` | Runs code in MATLAB Online, logs full output to Drive, returns tail with truncation notice when trimmed | Runs `matlab -batch` / `octave-cli --eval` in an isolated temp folder |
| `matlab_upload_and_run` | `main`, `files?`, `cwd?`, `timeoutSeconds?`, `persistWorkspace?` | Uploads main `.m` + companion data and runs inside the target folder; Unicode paths bridged automatically | Copies files into a temp working directory and runs them |
| `matlab_check_code` | `code` or `path`, `timeoutSeconds?` | Runs MATLAB `checkcode` and returns structured `issues` (`line`, `column`, `severity`, `message`) | MATLAB `checkcode`; Octave parser syntax check |
| `matlab_workspace` | `timeoutSeconds?` | Lists base-workspace variable metadata (`name`, `size`, `class`, `bytes`) without returning matrix contents | Inspects the saved `.mat` snapshot when `persistWorkspace` is enabled |
| `matlab_screenshot` | `figure?`, `highRes?`, `dpi?` | Default: instant canvas PNG (~75 ms). `highRes`: `exportgraphics` PNG at 72–600 dpi retrieved cleanly | Returns PNGs exported by the local driver |
| `matlab_read_file` | `path`, `timeoutSeconds?` | Reads a MATLAB Drive file via checksum-verified chunked transfer (up to 256 KB, Unicode paths supported) | Reads a local file directly |
| `matlab_session_status` | `deep?` | Reports page/login/IDE state, build hash, structure checks; `deep` adds `pwd`, release, and toolboxes | Reports engine kind, binary path, version, and official `matlab-mcp-server` detection |

Failures return stable machine-readable error codes with actionable next steps (`needs-login`, `ide-closed`, `busy-timeout`, `ui-changed`, `focus-refused`, `no-figures`, `local-unavailable`, …).

## Security boundaries

1. **No credential access**: never reads passwords, automates login forms, or exports cookies.
2. **User-authorized sessions only**: operates solely on a session the user already opened and signed in to.
3. **Standard interfaces only**: uses visible UI and public DevTools APIs without reverse-engineering private protocols.
4. **Local to your machine**: no hosted cloud execution service or third-party relay.

See **[SECURITY.md](SECURITY.md)** for full security scope and vulnerability disclosure details.

## Measured online benchmarks

Recorded end-to-end on **Edge 143 + CDP 9222 + MATLAB Online R2026b (build R427387d161)**. See [docs/LOCAL-SETUP.md](docs/LOCAL-SETUP.md) for local MATLAB/Octave setup details and environment differences.

| Area | Measured result |
|---|---|
| Command injection | 403-char command lands in **~5 ms** and completes in **~1.0 s** (vs ~6.6 s / 8.0 s per-character typing); 116-char command 6 ms / 681 ms vs 2.9 s / 3.7 s; zero dropped characters |
| Warm execution | First run installs the session helper in ~6.2 s; subsequent warm runs complete in **~2.1–2.6 s** (vs ~5.6 s without helper reuse) |
| Long output handling | Truncated 300-line / 1200-char outputs keep the omission count visible at the tail; complete `.log` file verified byte-exact |
| File retrieval | Chunked readback (~4 KB/s): 8 KB in ~1.9–2.2 s, 600 B `.log` in ~2.6–4.4 s on first attempt, 50 KB text in ~11.9 s |
| Clean workspace & Drive | Temporary helpers auto-cleaned on success and failure; user `.m` scripts and `.log` outputs stay intact; `matlab_workspace` leaves no stray variables in `base` |
| Unicode support | Chinese script + data files uploaded and executed in ~2.8 s; Chinese output file read back in ~3.6 s with original filename and identical bytes |
| High-res figures | 300 dpi `exportgraphics` PNG (**~1965×1575**, ~91 KB) exported and retrieved in ~31 s for one figure (4 figures ~188 s); temp exports removed automatically |
| Deep session probe | Returns `/MATLAB Drive`, release `R2026b`, version `26.2`, Signal Processing & Control System toolbox availability |

## Documentation

- **[docs/DESIGN.md](docs/DESIGN.md)** — architecture, tool surface, error model, security, roadmap
- **[docs/FINDINGS.md](docs/FINDINGS.md)** — measured MATLAB Online page structures, DOM selectors, and CDP behavior
- **[docs/LOCAL-SETUP.md](docs/LOCAL-SETUP.md)** — local engine setup/discovery, official `matlab-mcp-server` bridging, local vs online differences, and validation notes
- **[docs/PUBLISHING.md](docs/PUBLISHING.md)** — DSH plugin index packaging and distribution notes
- **[docs/PRIOR-ART.md](docs/PRIOR-ART.md)** — comparison with official and community prior art
- **[docs/DETAIL.md](docs/DETAIL.md)** / **[docs/DETAIL.zh.md](docs/DETAIL.zh.md)** — plugin store detail pages
- **[CHANGELOG.md](CHANGELOG.md)** · **[SECURITY.md](SECURITY.md)** · **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)**

## Disclaimer

Not affiliated with or endorsed by The MathWorks, Inc. MATLAB is a registered trademark of The MathWorks, Inc. Automated access may be subject to your software license and institutional policies; confirm permitted use before running.

## License

[MIT](LICENSE)

## More by DRAG0NM

- [Pare-DSH](https://github.com/DRAG0NM/Pare-DSH) — DeepSeek Harness plugin wrapping Pare's read-only AI disk investigation and approval-gated reversible cleanup.
- [Bridge-DSH](https://github.com/DRAG0NM/Bridge-DSH) — Visible delegation control panel and TLS-pinned MCP bridge for DeepSeek Harness (Web & Desktop).
- [Protean-DSH](https://github.com/DRAG0NM/Protean-DSH) — Circuit design as data: schematic, netlist, and ERC engine giving DeepSeek Harness agents a native EDA workflow.
- [astro-theme-interleaf](https://github.com/DRAG0NM/astro-theme-interleaf) — Multilingual Astro blog theme for quiet reading, refined typography, and restrained Japanese aesthetics.
- [Pare](https://github.com/DRAG0NM/Pare) — Standalone Windows desktop and CLI AI disk investigator with reviewable plans and reversible quarantine.
- [heartwork](https://github.com/DRAG0NM/heartwork) — Local-first health canvas measured against your own baseline, with an evidence-gated AI coach.
- [SiteMind](https://github.com/DRAG0NM/SiteMind) — Facility-asset cognitive multi-agent turning manuals, SOPs, tariffs, and work orders into provenance-tracked decisions.
