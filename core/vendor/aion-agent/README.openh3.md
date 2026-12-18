# OpenH3 runtime patch

Vendored from [iOfficeAI/aionrs](https://github.com/iOfficeAI/aionrs) v0.2.11, commit
8e61a90329fa9f67c4fdf7e97fe02c24dba33f75 (Apache-2.0; see LICENSE).
The standalone Cargo manifest retains the pinned upstream dependency graph.

OpenH3 adds opt-in AgentBootstrap::structured_children(bool), default false.
When enabled, AgentSpawner::spawn_parallel polls child futures with join_all,
so dropping the parent turn drops all children and their provider receivers.
Results retain input order and children run concurrently. The original spawned
task path remains the default for BYOK.

The opt-in is selected only by the managed OpenH3 manager, including resume.
This stops local model work; it cannot undo supplier work already accepted or
arbitrary tool side effects already started. Tests use local synthetic servers.
Upstream e2e/acceptance targets require the explicit, default-off
`live-provider-tests` feature, so default workspace checks cannot run them just
because credentials are present. They are not run here.

## Embedded runtime changes

The embedded agent checks the host's live approval mode for each call.
The model receives one definition for equivalent built-in MCP aliases.
Old conversations can still refer to either registered name. Tool execution
checks the current policy independently of the definitions sent to the model.

For large MCP catalogs, `bootstrap/selection.rs` keeps general tools and web
research available. Explicit creator sessions keep their media tools visible.
`ToolSearch` indexes names and descriptions once per policy change. A lookup
can activate up to six schemas for the next model request, with at most twelve
recent selections per task. Searching does not run the selected tools.
Repeated prompts can reuse up to three successful read choices from the same
session. The selector never copies arguments, results or approval decisions.

OpenH3 registers `ReadDocument` in the host after bootstrap. Reserve its name
and `openh3_session_capabilities` alongside the native tools during MCP setup.
The document reader uses local OCR for scanned attachments and shares the
native file-read permission. It passes extracted text to the model as tool
output. The original binary stays on the device for this operation.

Run `cargo test -p aion-agent --lib` and
`cargo test -p openh3-ai-agent --test document_integration` from `core`.
The opt-in `desktop_research_round_trip` test needs the desktop Node runtime,
the bundled MCP service and public web access. Its model endpoint uses loopback.

## Interrupted desktop turns

While the desktop approval loop executes a batch, the session directory
contains a short-lived `tool-progress.jsonl` next to `state.json`. It stores
per-call progress, results and follow-up blocks. A regular session save folds
the progress into history and removes the file. Keep it with the same session
when moving active state, and treat it as private conversation data.

On restart, the loader matches the saved turn and its progress. An interrupted
action can have an unknown outcome. Recovery preserves that uncertainty and
does not dispatch a replacement. Check existing output or job status before
starting another action. This protects against application interruption.
Individual progress entries are not synchronously flushed to physical media,
so a power failure can still lose recent writes.
