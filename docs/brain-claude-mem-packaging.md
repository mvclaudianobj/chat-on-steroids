# Brain claude-mem vendor runtime (Linux)

The upstream release **claude-mem 16.1.3** is pinned to the official npm
artifact `https://registry.npmjs.org/claude-mem/-/claude-mem-16.1.3.tgz`
(SHA-256 `68ece315714cde7cf6d062df1ea88c35bd19f6ebffb4115550c547db2a04b29e`).
Bun **1.4.5**, Linux x64, is pinned to
`https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64.zip`
(SHA-256 `94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb`).
The unzipped Bun SHA-256 is
`f05d28a3862f4b84395c7fa32480b835dd47482e80b7e7a49a115227f0c06083`.
Upstream bundled worker SHA-256 is
`16cfe9e0dc3347a0a88a8190e08d63d17a8501d3a348b1c3f475b61fca260898`.
The npm bundle includes upstream Apache-2.0 LICENSE/NOTICE; do not replace
`THIRD-PARTY-NOTICES.txt` or edit existing user-data.

`node scripts/prepare-brain-claude-mem.mjs --arch=x64` downloads only those
two exact pinned URLs during package preparation into a private temporary
directory, follows HTTPS redirects only to the npm registry or GitHub release
asset hosts, verifies the archive SHA-256 before extraction, verifies the Bun
and worker payloads, then removes the temporary archives. No vendor tarballs
are tracked in Git, and no network access occurs at app startup. The script
stages immutable assets under `resources/packaging/claude-mem/linux/x64`; the
Linux package includes them from `extraResources/claude-mem`. No `npx`, system
Bun, installer side effect, model download or CLI config changes occur.
The current ARM64 release is explicitly **unsupported** (no pinned Bun ARM64
asset). No activation is permitted there. No Windows/macOS vendor assets are
included in this Linux slice.

The observer adapter binds an ephemeral 127.0.0.1 port and authenticates with a
random bearer token. It is bounded to one in-flight request and rejects work
while the user/decision outbox is busy. It invokes the existing ChatGPT
`requestBrowserDecision()` helper, never external paid/trial auth. Activation
is enabled by default for the first version opening and starts after account
validation; the user can turn it off. The existing Brain SQLite/FTS5 remains
in place as the durable fallback. The worker launcher
passes `CLAUDE_MEM_PROVIDER=openai-compatible`,
`CLAUDE_MEM_ONLINE_OPTIN=false`, and only a strict env allowlist (no external
keys). Chroma/uv remains optional and is not installed here.

Claude Code, Codex and OpenCode hooks are opt-in per CLI after one native
confirmation lists the exact files and changes. Config backups are kept beside
the private hook journal; Undo restores only files whose bytes still match the
integration and leaves later user edits alone. OpenCode uses a managed V1 plugin
registered in `~/.config/opencode/opencode.json`; it translates `chat.message`,
`experimental.chat.system.transform`, and successful `tool.execute.after` events
to the pinned worker's generic `hook raw` contract. The plugin file and global
registration are journaled together. OpenCode V1 has no tool-failure lifecycle
hook, so failed tool calls are not observed. The context transform appends
worker context to the system array; it does not claim to rewrite the system
prompt.

The Linux x64 `.deb` test package must be exercised with a temporary HOME,
temporary userData and a safe loopback port. This document does not imply live
CLI config integration or provider behavior merely because the app package
contains the pinned runtime.
