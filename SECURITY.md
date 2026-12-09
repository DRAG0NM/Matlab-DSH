# Security Policy

## Security boundaries

**Matlab-DSH** is built for local execution and user-controlled sessions:

1. **No credential access**: never reads passwords, automates MathWorks login forms, or exports browser cookies and tokens.
2. **Localhost & local process only**: connects solely to an Edge remote-debugging port (`localhost:9222` by default) that you launched yourself, or spawns local MATLAB (`-batch`) / GNU Octave (`octave-cli`) subprocesses directly on your machine.
3. **Standard interfaces only**: interacts with visible IDE DOM controls and standard DevTools APIs; does not reverse-engineer private MathWorks protocols.
4. **Scoped file cleanup**: automatic helper cleanup only targets temporary execution and read-back helper files, never user `.m` scripts or `.log` outputs.
5. **No hosted relay**: runs entirely on your machine with no external proxy or telemetry server.

## Supported scope

Security fixes apply to the current `1.0.x` line on `main` (`@drag0nm/matlab-dsh`), covering both the `online` and `local` execution backends.

## Reporting a vulnerability

If you discover a security issue (such as unsafe path handling, unintended file deletion, or command injection outside documented tool behavior):

- Use **GitHub Security Advisories** (**Security → Advisories → Report a vulnerability**) on [DRAG0NM/Matlab-DSH](https://github.com/DRAG0NM/Matlab-DSH) for private disclosure; or
- Open a non-sensitive [GitHub Issue](https://github.com/DRAG0NM/Matlab-DSH/issues) if no secrets, personal paths, or private exploit details are involved.

Never attach MathWorks credentials, personal profile directories, or session cookies to any report.
