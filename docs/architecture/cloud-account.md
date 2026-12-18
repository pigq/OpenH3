# Cloud account contract

The native client signs in to one New API user and uses that user's existing
wallet and billing services. BYOK provider configuration remains independently
usable. The public local contract is defined in
[`cloud_account.rs`](../../core/crates/openh3-api-types/src/cloud_account.rs).
Core, desktop main and browser transport implement the routes below. This does
not assert production deployment. Contract fixtures and behavioral HTTP tests use
controlled loopback servers and SQLite, not production gateway recordings.

## Trust boundary

The desktop renderer uses the narrow `electronAPI.cloudAccount` operation API;
Electron main calls `/api/cloud-account/*` on its owned Core. WebUI uses the
existing same-origin HTTP bridge. Every route, including capabilities,
registration, recovery and login, requires
the authenticated local application identity. Cloud login establishes a remote
account association; it does not replace local authentication. Handlers derive
the local owner from `CurrentUser`, never a body/query `user_id`. Account IDs in
responses identify the remote account and cannot select a local owner.

All mutations require CSRF protection. The generic middleware needs deliberate
integration: [`auth_middleware`](../../core/crates/openh3-auth/src/middleware.rs)
injects a default user in local mode and accepts conversation helper credentials
in other modes;
[`csrf_middleware`](../../core/crates/openh3-auth/src/csrf.rs) exempts the helper
header channel. The current
[`app router`](../../core/crates/openh3-app/src/router/routes.rs) also skips its
global CSRF layer in local mode. Cloud account routes must enforce the trusted
desktop session boundary and CSRF in local mode as well, and must reject
conversation helper credentials. Merely attaching the existing generic guards
does not prove these requirements. Route tests must exercise unauthenticated,
missing/invalid CSRF, helper-channel and cross-user cases.

Success payloads use the existing `ApiResponse<T>`; failures use `ErrorResponse`.
Empty successful operations use `ApiResponse<()>`. Public DTOs reject unknown
fields. Password and verification-code requests do not implement `Debug` or
`Serialize`; they must not be echoed, persisted or logged. Public responses
contain neither access/refresh/inference credentials nor dashboard roles,
permissions or administrator capabilities. Never proxy a raw upstream response
or error body to the renderer. The configured gateway origin is trusted Core
configuration, not a request field.

## Local routes and payloads

All paths in this table have the `/api/cloud-account` prefix. Every timestamp is
Unix seconds. Types below have the `CloudAccount` prefix in Rust.

| Method and suffix               | Request                        | Success data                    |
| ------------------------------- | ------------------------------ | ------------------------------- |
| `GET /capabilities`             | None                           | `CapabilitiesResponse`          |
| `POST /email-code`              | `EmailCodeRequest`             | Empty                           |
| `POST /register`                | `RegisterRequest`              | `RegisterResponse`              |
| `POST /login`                   | `LoginRequest`                 | `SessionResponse`               |
| `POST /auth/verify`             | `VerifyRequest`                | `VerifyResponse`                |
| `POST /password/reset`          | `PasswordResetRequest`         | `PasswordResetResponse`         |
| `POST /password/reset/complete` | `PasswordResetCompleteRequest` | `PasswordResetCompleteResponse` |
| `GET /session`                  | None                           | `SessionResponse`               |
| `GET /me`                       | None                           | `SessionResponse`               |
| `POST /logout`                  | Empty JSON object              | `LogoutResponse`                |
| `GET /wallet`                   | None                           | `WalletResponse`                |
| `GET /models`                   | None                           | `ModelsResponse`                |
| `POST /usage`                   | `UsageQuery` (JSON filter)     | `UsageResponse`                 |
| `GET /devices`                  | None                           | `DevicesResponse`               |
| `POST /devices/revoke`          | `RevokeDeviceRequest`          | `RevokeDeviceResponse`          |
| `POST /topup/options`           | Empty JSON object              | `TopupOptionsResponse`          |
| `POST /topup/quote`             | `TopupQuoteRequest`            | `TopupQuote`                    |
| `POST /topup/create`            | `CreateTopupRequest`           | `TopupOrder`                    |
| `POST /topup/orders`            | `TopupOrdersQuery`             | `TopupOrdersResponse`           |

`SessionResponse.state` is one of:

- `disabled`: the product feature is disabled.
- `unconfigured`: no usable trusted gateway configuration is available.
- `disconnected`: no connected account or pending verification exists.
- `verification_required`: password verification succeeded but a supported
  second factor is required. The response includes a local `challenge_id`,
  expiration and supported `totp`/`backup_code` methods.
- `connected`: Core has established the account association and activated its
  device grant; `account` contains only ID, username, display name and nullable
  email.
- `reauth_required`: the prior association cannot authenticate, for example
  after expiry, revocation or a security-version change.

Transport failure is a sanitized error, not evidence of logout or a zero
balance. Core binds each local challenge handle to the local owner, gateway,
remote flow and login attempt. Another user cannot complete it. A new attempt
invalidates the old local handle; expired or consumed challenges cannot be
replayed. The gateway's `flow_token` stays private to Core.

Session responses with a configured gateway carry `generation` as a decimal
string, taken from the exact original SQLite grant or challenge snapshot.
It changes on login admission, local disconnect and invalidation, including
reconnecting the same remote account. Refreshing the same grant preserves it.
Disabled and unconfigured responses remain readable without a generation or
gateway. A delayed original session/profile read must fail with conflict if its
grant changes; an independently fetched newer generation must never label old
account data.

`RegisterResponse` is only `{"status":"registered"}`. It creates no local
connection and requires a separate login. Registration always accepts an email
input; `verification_code` is conditional on the advertised policy. The server
must not bind an unverified address merely because it appeared in that input.
Email-code purposes are `registration` and `password_reset`. Successful recovery
does not sign in, return a generated password or reveal whether the email exists.

Recovery has two stages. `/password/reset` accepts only email and email code,
returning `ready {challenge_id, expires_at}` or `verification_required`. An enrolled
MFA factor must be verified before readiness. `/password/reset/complete` accepts
the local ready handle and `new_password`; it consumes the private reset proof
and changes the password atomically. No password is stored while MFA is pending.
The ready handle is not the gateway proof token and is bound to the local owner.

Device revocation starts with `device_id` and returns `revoked` or
`verification_required`; enrolled MFA is required, or current-password
reauthentication when no MFA is enrolled. A `revoked` result is valid only after
the server has consumed an appropriate bound authorization, or for an already
revoked owned device. Verification descriptors carry purpose `login`,
`password_reset` or `device_revocation`. `VerifyRequest` is discriminated by
`method`: `totp` and `backup_code` take `code`, while `password` takes `password`.
The server checks the requested method against the bound ceremony's policy.
`VerifyResponse.result` is `login {session}`,
`password_reset_ready {challenge_id, expires_at}` or `device_revoked`; a successful revoke verification
completes the exact device action stored in the challenge. The caller cannot
switch the challenge purpose or target.

Capabilities describe registration, email verification, password login and
password recovery, plus local availability. They never describe administrative
permissions. `anti_bot: "unsupported_required"` means the deployment requires a
ceremony that this native flow cannot perform. Affected actions must fail closed
with a useful native error; the client must not silently bypass Turnstile. When
availability is `disabled` or `unconfigured`, action flags are false. Password
encryption policy is handled privately by Core rather than exposed to the UI.
Validated nonsecret `password_min_length` and `password_max_length` are exposed
only when the native policy is supported; otherwise both are null and action
flags are false. These codepoint limits apply to registration and replacement
passwords. Existing login and password proof do not impose registration minimums.

The renderer mounts one account lifecycle inside the authenticated application
providers, shared by modal settings, routed settings, sidebar and model menu.
The local WebUI user ID takes precedence; desktop waits for the existing Core
current-user resolver. Remote account IDs are never local owner IDs. SWR schedules
status reads and existing `providers` cache refreshes. Form operations capture
the original owner and transient epoch; cancellation, owner replacement and an
unrelated grant generation change discard late results and clear form secrets.
Reads during an identity mutation cannot overwrite that mutation's expected
local transition or discard its remote revocation outcome. Completed login and
proof results establish a SWR publication boundary so an earlier read cannot
replace them at the same generation. Read data and errors retain their original
owner, epoch and authentication publication boundary; later reads remain valid.
Official provider admission remains Core-owned; authentication does not select a
model or send a request. Catalog refresh failure preserves connected account status and also
revalidates the providers cache.

Registration is acknowledged as creating a service account, without claiming
acceptance of unseen terms. Deployment prerequisite: the operator must supply
service terms; published legal content or a terms URL is not configured by this
feature. Email input is omitted in the native form when verification is disabled,
and the UI explains that no email is bound in that case.

`PageQuery` uses `page` and `page_size`, defaulting to 1 and 20. Routes must reject
`page < 1` and `page_size` outside 1–100 before remote I/O; Rust unsigned fields
alone do not enforce these bounds. The native usage read additionally caps page
at 1,000,000 and validates ordered nonnegative Unix times plus model/device byte
bounds. Usage responses use `page`, `page_size`, `has_more` and `items`, without
`total`. Top-up orders use the gateway cursor `before_id` (nonnegative JS-safe
integer), `page_size` (0/omitted defaults to 20, otherwise 1–50), optional
`order_id` (at most 64 bytes) and `status`. Results retain `items`, `has_more`
and `next_before_id`, without page/total fiction. Order IDs and device IDs are
opaque remote identifiers; every lookup/revocation must check authenticated
account ownership, including a request to revoke the current device.

## Authoritative billing display

`Money` uses a decimal `amount` string and ISO currency; `Quota` uses an `amount`
string and explicit unit, such as `new_api_quota` or `tokens`. There are no
floating-point monetary fields in this contract. The adapter must preserve
server precision and validate decimal shape, sign and bounds; string types alone
do not implement financial validation. The renderer never converts quota to
currency, applies group ratios, evaluates pricing expressions, subtracts a
subscription balance or predicts a final charge.

`WalletResponse.as_of` is the gateway snapshot's observed Unix time. Core must
retain that time when serving a cached value, so the UI can identify stale data.
`WalletResponse` distinguishes three sources:

- `wallet_balance`: `available {amount}` or `unavailable`, sourced from the user
  wallet. A missing value is never displayed as zero.
- `subscriptions`: `available {items}` or `unavailable`. An available empty list
  means no applicable subscriptions. Each item has its own server-calculated
  remaining allowance and expiry; `unlimited` is explicit.
- `device_limit`: the current device's normal inference token allowance,
  `limited {amount}`, `unlimited` or `unavailable`. An unlimited device token does
  not imply unlimited wallet funds. This field is not a maximum device count.

Catalog models retain verification evidence, protocol, text/tools capabilities,
context/output limits and ordered per-group quotes. Quotes preserve token,
request and dynamic-expression pricing fields, group ratio, quota conversion,
cache write semantics and disclosed surcharges. Expression text is display-only.
The exact current installed contract and its supported intersection are described
below under Implemented account transport.

Usage exposes consume and refund log observations with original debit/credit
direction and nullable quota. They are explicitly not reconciled; unavailable
logging and unsupported log databases remain unavailable. No pending charge,
final settlement watermark, lifetime spend or task association is fabricated.
No raw log other payload, provider secrets or admin-only metadata crosses the
local API.

Top-up options retain gateway status and unsupported providers. Initial support is
EpayV1 signed HTTPS submit URLs only. Quotes retain the original integer amount,
input unit, payment method, provider, exact decimal CNY payable, credited quota,
quota unit, conversion/quote versions and `fee_scope: gateway_payable_total`.
Creation accepts amount, method, 64-byte quote version and the original stable
owner-scoped idempotency key (16–64 ASCII letters, digits, underscore or hyphen).
Amounts are bounded to 1–9,007,199,254,740,991 before I/O. The gateway owns pricing,
configured bounds, capacity and immutable replay; the client never recomputes them.
A response loss requires deliberate replay with the same key and original terms.
Quote/idempotency conflict, wallet capacity and temporary verification/configuration
unavailability have distinct fixed codes; no mutation or 401 is automatically replayed.

Orders preserve owner, order ID, pending/paid/failed/expired state, created/completed
times and independent handoff status/expiry. `expiry_scope: local_handoff_only`
does not imply cancellation, refund or remote unpayability. A previously opened
remote checkout may pay late and credit its original owner once. Only gateway
fulfillment establishes payment; browser return is never proof. Owned order reads
never issue checkout URLs or change status. Failed reads remain failures, not empty history.

Create/replay may return a transient checkout URL. Core validates bounded HTTPS,
userinfo/control/backslash/fragment rejection and known credential exclusion with
fixed errors. Signed parameters remain byte-for-byte unchanged; there is no invented
host allowlist. The URL must never enter app history, logs, telemetry, localStorage,
clipboard or Debug DTOs. There is no client payment ledger or task auto-resume.

Desktop `topupCreateAndOpen` is a deliberate main-only composition of create/replay
and Electron's mature `shell.openExternal`, bound to that operation's validated result.
It accepts only original creation fields, never a renderer URL. A narrow main epoch
fences stale results before and after the opener awaits. Opener failures discard
all dynamic text and return a fixed code plus the original order without its URL;
the caller retains the original key. It bypasses the generic shell HTTP path, whose
logging and dynamic errors are unsuitable for signed URLs. Plain `topupCreate`
returns the transient result. WebUI can keep a browser-local `browserCloudCheckout`
closure for a deliberate second click (discard it on identity changes); it uses
`window.open` on the client browser and never an OS opener on the Core server.
Its boolean means the open request was attempted, not that a window/payment succeeded.
The native purchase panel uses this handoff. App history exclusion cannot control
external browser history after a deliberate handoff. Controlled integration tests
replace only the physical checkout opener and never navigate to the signed URL.

## Existing New API evidence

The inspected upstream source is the
[QuantumNous/new-api v1.0.0-rc.49 tag](https://github.com/QuantumNous/new-api/tree/v1.0.0-rc.49).
The extracted source archive was committed locally as
`1f3d563b4a4da8e9cdf9be7b1acb8326fda68add`; that identifier is a local archive
baseline, not an upstream GitHub commit.
Paths below describe the unextended archive baseline. The native extension is
implemented separately in the current gateway checkout and validated locally.

| Existing source                                                                          | Verified behavior and reuse boundary                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `router/api-router.go`, `controller/user.go`                                             | Dashboard register/login/self routes exist. `Register` enforces policy and inserts a common user; it may create a permanent default inference token when `GenerateDefaultToken` is enabled. Its result is not a login. Do not call this controller unchanged for native registration.                                        |
| `controller/user.go::Login`, `GetPasswordEncryptionKey`                                  | When password encryption is enabled, login requires `password_encrypted` and `encryption_key_id`; plaintext alone is rejected. Core must honor the deployment policy.                                                                                                                                                        |
| `service/auth_session.go`, `service/auth_token.go`, `model/user_session.go`              | `CreateLoginSessionAtAuthVersion` and `RefreshLoginSession` use existing session/security versions and refresh rotation. Access TTL is 15 minutes, session TTL 30 days, replay window 30 seconds. The existing JWT audience is `new-api-dashboard`; a desktop audience is additional work.                                   |
| `service/login_verification.go`, `service/security_verification.go::VerifyTwoFactorCode` | `StartLoginVerification` creates an expiring flow. `VerifyLoginCode` accepts TOTP or backup codes through shared verification; completion consumes the flow and creates a session atomically. Desktop audience/grant binding must preserve these checks.                                                                     |
| `model/auth_flow.go`                                                                     | `AuthFlow` stores purpose, identity binding, expiry and consumed state. `ConsumeAuthFlowWithAction` consumes the flow and runs the action in one transaction, rolling back on failure. Reuse this primitive for native email ceremonies.                                                                                     |
| `common/verification.go`, `controller/misc.go::ResetPassword`                            | Old email-code storage keeps plaintext codes in a process-local map; verification does not consume them. Old reset generates and returns a random password, then deletes the code separately. This is not the proposed native recovery protocol.                                                                             |
| `model/user.go::InsertWithTx`, `ResetUserPasswordByEmail`                                | Shared user insertion initializes the existing wallet. Reset hashes the password and increments auth version in a transaction, then publishes auth cache and revokes sessions. Native reset must combine flow consumption with the shared atomic security helpers; nesting the old handler does not establish that property. |
| `controller/user.go::buildSelfUserData`, `model/token.go`, `model/subscription.go`       | Dashboard self data includes wallet quota plus role/permissions; token remaining quota and unlimited flag are separate; subscription total/used/reset/expiry fields are separate again. Public native projection must select safe fields.                                                                                    |
| `model/pricing.go`                                                                       | Pricing includes ratios, fixed prices, billing expressions and plugin variants. It is not always a pair of token prices.                                                                                                                                                                                                     |
| `controller/log.go::GetUserLogs`, `common/page_info.go`                                  | User log scope comes from authenticated context. Existing page query spelling is `p` with `page_size` (legacy aliases exist); responses expose `page`, `page_size`, `total`, `items`, and page size is capped at 100. The native adapter translates names and validates a lower bound.                                       |
| `controller/topup.go`, `model/topup.go`, `common/constants.go`                           | Existing topup options, payment creation, account-scoped order listing, quota capacity checks and provider settlement are the source of topup behavior and status. Reuse these services and ledger.                                                                                                                          |

Billing adapter work must follow the upstream `.agents/rules/billing.md`, read
for this contract: use existing quota conversion and wallet capacity helpers,
bound untrusted amounts, preserve overflow protections and retain settlement
authority. `pkg/billingexpr/expr.md` describes expression semantics; this change
only transports their display text and does not change expression evaluation.

## Private gateway lifecycle

The Core account lifecycle now lives under `openh3-system::provider::cloud_account`.
AppServices constructs it and the guarded local HTTP transport. Construction takes a
trusted, immutable HTTPS origin (explicit loopback opt-in for development), a
persistent storage encryption key, and `ICloudAccountRepository`. Migration 047
stores encrypted grants bound to local owner, issuer, remote subject, device and
a fresh managed provider. Provider creation and pending persistence are atomic;
activation and rotation commit before connected state or inference credentials
are returned. Generation tombstones fence remote replies after logout.

First-external-user data adoption preserves both the cloud identity binding and
its managed provider under the original local owner. It still adopts BYOK rows
and conversations. An adopted conversation's old cloud provider cannot resolve
under the new owner; that owner must explicitly establish a new cloud binding.
The original owner retains its grant and ability to revoke the remote device.

An active or pending binding must be explicitly logged out before another login.
Logout disables the provider and clears credentials before remote revocation;
`remote_revocation` is `confirmed`, `unconfirmed`, or `not_needed`. Unconfirmed
means no confirmation was received; there is no background revocation queue.
The UI must display this outcome when switching accounts. The old provider ID
remains disabled, and the next connection creates a new ID. Password-reset
completion returns `session_cleanup_pending`; true still means the password was
committed and its proof consumed. It must not invite replaying that proof.

The current adapter follows `controller/native_account.go`,
`controller/native_account_dto.go` and `common/password_crypto.go` in the pinned
gateway worktree at `27fc5147c0fac86381f1e2678492e6008889f56e`. Email delivery uses
`{email, request_id}`; recovery ownership is proven through `/auth/verify`;
reset-ready uses a private `flow_token`, not a `reset_proof` field. Complete-reset
returns `{state: "password_reset", session_cleanup_pending}`. Password encryption
uses the advertised v2 RSA-OAEP/SHA256 + AES-256-GCM envelope with the gateway's
key ID, never an automatic plaintext fallback.

## Verification scope

`cloud_account_contract.rs` fixes public JSON shapes, string monetary quantities,
unknown-field rejection, state distinctions and the separation between
registration and login. Compile-fail documentation tests prevent password DTOs
from gaining `Debug` unnoticed. These checks do not verify authorization, CSRF,
remote audience isolation, expiry/replay, per-device inference revocation,
payment callbacks, decimal validation or real gateway compatibility. Those need
route/service tests and pinned gateway integration tests as implementations land.

The lifecycle implementation records sanitized lifecycle outcomes, never passwords,
codes, flow/access/refresh/inference tokens, raw remote responses or checkout
URLs. Audit financial transitions through existing gateway billing observability.

## Implemented account transport

Core exposes capabilities, session, me, devices, email-code, register, login,
auth/verify, password/reset, password/reset/complete, logout and devices/revoke
under /api/cloud-account. Authenticated billing observations additionally expose
GET wallet, GET models, POST usage (a bounded typed filter body), and the four
POST top-up operations above. The billing adapter follows gateway commit
`dacf661fc0bbb78bca4b2b45c3e9e7b51079d938`, specifically
`model/native_billing_reads.go` and `service/native_model_catalog.go`.
Requests use the public DTOs and ApiResponse/ErrorResponse; JSON is capped at
16 KiB and every response is no-store. Unknown fields and queries are rejected.
The one query option for automatic catalog reads is `GET /api/cloud-account/models?fresh=true`.
The query-free route remains the explicit refresh action.
Local-auth, cloud-auth, verification, policy, rate-limit and transport failures have
distinct fixed codes. Rate-limit responses retain Retry-After. Neither transport
replays cloud operations after a 401. Polling reads do not consume the per-user
sensitive-action budget. Logout also bypasses that budget so failed attempts
cannot prevent local disconnect.

Wallet and usage timestamps are original observation times, not settlement
watermarks. Signed quota strings, unavailable reasons, subscription reset state,
refund direction, nullable usage quota, exact token strings and pagination
`has_more` survive unchanged. Usage is `not_reconciled`; it has no total or
inferred lifetime spend. Only known funding fields cross the boundary.

Catalog prices preserve ordered per-group quotes, expression semantics/version,
cache rates/modes and all disclosed surcharges. They describe observed rules,
never a frozen final charge. The supported selection intersection uses exact
model IDs with one verified protocol per ID; IDs verified for both protocols are
shown with `ambiguous_model_protocol` and neither variant is admitted. Official
capabilities come from the verified entry for the selected ID. Name patterns
do not determine the protocol, input support or tool permissions. The gateway
independently rechecks every inference. Database updates match the owner,
issuer, generation, subject and managed provider. Unavailable, malformed or
failed reads block new admission without affecting a replacement account or BYOK.

Core shares concurrent catalog reads for the same grant across windows. A
completed observation is fresh for 30 seconds. Login, restoration, focus,
reconnect, image attachment and turn preparation can request a freshness check.
The renderer coalesces failures during reconnection and waits from completion
before checking again. Explicit refreshes still respect `Retry-After`. A cold
process obtains a verified catalog before sending. If the cached observation
disagrees with persisted admission, Core can refresh once before dispatch.
Repeated tool calls use local checks. They never poll the catalog endpoint.

Core, main and the browser cloud HTTP path use finite success-body limits: models 8 MiB, wallet 512 KiB and
usage 2 MiB, and top-up options/orders 128 KiB; credentials and every error remain capped at 64 KiB. Declared and
streamed sizes are checked, redirects are disabled, and requests have deadlines.
Only the identity-bound catalog and active credential recovery described below
add automatic retries; sensitive mutations retain their existing single-attempt contract.
These are practical client limits, not support for every
administrator configuration: options allow the currently supported 3 methods × 32
amounts, and orders allow 50 entries. Oversized responses fail with sanitized protocol or
transport errors without truncation. The client also bounds each evidence field
to 1 MiB and each expression to the gateway's 65,536-byte limit.

Configuration is read once at process bootstrap and can be injected as typed
CloudAccountTransportConfig in tests. OPENH3_CLOUD_ACCOUNT_ENABLED=1 opts in;
the default is disabled and no endpoint. OPENH3_CLOUD_ACCOUNT_ENDPOINT is a
trusted operator-controlled HTTPS origin; the renderer cannot select it.
OPENH3_CLOUD_ACCOUNT_ALLOW_LOOPBACK_HTTP=1 permits only explicit loopback HTTP
for development. OPENH3_CLOUD_ACCOUNT_TRUSTED_ORIGINS is a comma-separated list
of browser origins. Host and forwarded headers do not establish trust.

Electron main generates a fresh in-memory capability per launch and injects it
only into its owned Core child's environment. Core consumes and removes it while
still single-threaded, before runtime initialization or login-shell probing, so
even plain subprocesses cannot inherit it. It remains only in typed application
state. Main bootstraps CSRF through local /health without the capability or any
cloud I/O, and uses bounded, redirect-free fetches. The preload cloudAccount operation accepts
only the native operation union, never headers, paths, URLs or owner IDs. Only
the owned window's top-level frame on the packaged renderer document or the
configured unpackaged development URL can invoke it (hash navigation is allowed).
The synchronous port API is unchanged. Desktop cloud IPC currently supports Local
identity mode only; nonlocal capability-only requests fail LOCAL_AUTH_REQUIRED.
The renderer must use this IPC in desktop mode and must never fall back to direct
unauthenticated HTTP when it is unavailable.

WebUI requests, including requests forwarded into a Local Core, require a real
UserSession plus a configured trusted Origin (or same-origin Referer on GET) and
CSRF for mutations. The static server marker forces session authentication and
cannot be combined with the desktop capability. All current and legacy helper
credential headers are rejected independently. Cloud routes run outside the
global permissive CORS path and retain the existing update-admission gate; other
identity and BYOK routes retain their behavior.

Access logs use generated request IDs and literal route labels, with no query
keys or values. Malformed input and unknown field errors use fixed text. The
HTTP bridge suppresses cloud bodies and sanitizes errors before retaining them.
The capability is filtered from inherited agent environments and spawn builders.
Tests use in-memory SQLite, local gateway fixtures and synthetic credentials;
no real email, inference, payment or account credentials are used.

## Managed provider transport seam

`core/vendor/aion-providers` copies the `aion-providers` crate from
[`iOfficeAI/aionrs`](https://github.com/iOfficeAI/aionrs/tree/8e61a90329fa9f67c4fdf7e97fe02c24dba33f75/crates/aion-providers),
tag `v0.2.11`, commit `8e61a90329fa9f67c4fdf7e97fe02c24dba33f75`.
The original Apache-2.0 license, source layout, projectors, parsers and upstream
tests are retained. The Cargo patch follows the existing `aion-mcp` convention;
the provider crate is also a workspace member so its original dev tests run.
Its standalone manifest derives dependency versions/features from that pinned
workspace; `workspace-hack` remains the pinned Git build helper. The additional
test dependencies use the upstream lock versions. Existing locked dependencies
are not upgraded.

The patch adds only an opt-in `OpenAIProvider::new_managed` constructor and the
associated transport, stream, error and diagnostics policy. `OpenAIProvider::new`
retains BYOK defaults. The caller supplies a trusted validated issuer origin,
private inference credential and explicit catalog `OpenAiApiMode`. The constructor
fixes the endpoint to `/v1/chat/completions` or `/v1/responses`, overriding a custom
compatibility path without guessing from model names. Credentials are held in
private types without Debug/Serialize and the managed authorization HeaderValue
is marked sensitive.

Verified in `transport.rs`, `retry.rs` and `stream_runner.rs`: managed clients
disable redirects, reqwest's automatic retries and nested generic retry loops.
One initial-request budget allows the first attempt plus at most five retries
for HTTP 408, 429, 5xx and eligible connection failures before submission.
Canonical JSON errors inside HTTP 200 responses use that same budget. Backoff
starts at 500 ms, doubles to 8 seconds and adds bounded jitter. Retry-After seconds
and HTTP dates are honored as minimum delays; a hint exceeding the bounded wait
policy stops recovery instead of retrying earlier than requested. Retries can
start for up to 120 seconds from the initial attempt. Each retry rechecks the
original grant, pinned protocol and current tool and image permissions locally.
Once a gateway returns `X-OpenH3-Failover: exhausted` with
429 or 503, the desktop can submit one more time within that same budget. A
stream that starts continues under its normal lifetime and idle limits.
Permanent authentication, request, redirect and certificate
configuration failures do not enter the transient retry loop. Cancellation drops
both pending I/O and backoff. Failed attempts do not emit terminal conversation
errors; exhaustion emits the final sanitized classification once.

### Correctable HTTP 400 responses

Only managed, stateless `/v1/responses` requests with `store=false` qualify for
correction before a stream is exposed. The client inspects the structured
error code and changes only optional metadata.

| Rejection                                    | Correction                                                                                                                                                                     |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `unsupported_parameter` with `param=include` | Omit the projector's exact `["reasoning.encrypted_content"]` include list.                                                                                                     |
| `invalid_encrypted_content`                  | Remove reasoning items carrying nonempty encrypted content from the projected history.                                                                                         |
| `native_request_failed`                      | On a tool continuation only, remove opaque reasoning items and optional function-call item IDs and status fields. This fallback is available only before any other correction. |

Each change must remove something present in the request. The first two
rejections can require two different corrections. A repeated rejection,
an unknown code or an unchanged body stops this path. All corrected sends
consume the same retry count and 120-second retry window as transport recovery.
The original model, user inputs, `call_id` bindings and tool results stay
intact. The transport never invokes the tools or edits the saved session.
The client can log a validated `X-Oneapi-Request-Id` and the correction type
to correlate a rejection with the gateway. A generic gateway error alone
cannot identify the upstream cause.

### Stream recovery and diagnostics

The consumed SSE stream is never replaced with a new POST, including an empty
or malformed stream. Lost response headers after submission and truncated
HTTP 200 JSON bodies have uncertain outcomes. Recovery stops without another
POST. The client makes no assumption about gateway idempotency or settlement.
Verified in `stream_resume.rs`: a gateway-provided resume identifier enables up to
five authenticated GET reattachments to the original SSE byte stream, preserving
parser state and partial UTF-8/frame bytes. Reattachment never resubmits the POST.
It requires an explicitly enabled compatible gateway and the original process's
bounded buffer. A receiver dropped before completion sends DELETE to cancel the
original request. Completion disarms cancellation. A gateway restart, expired
buffer, rejected offset or upstream generation failure remains a terminal error.
The managed client has a 15-second connection timeout. One 330-second deadline
covers the initial submission, backoff, response headers and stream consumption.
This accommodates the gateway's 300-second processing window. SSE comments
neither count as output nor extend the deadline. The client inspects eligible HTTP 400
rejections and the native HTTP 402 balance code for at most one second and
64 KiB each. It drops other HTTP error bodies. The existing bounded 64 KiB
success-JSON inspector is retained. Error values retain a status where available
and fixed categories, removing raw upstream body, URL and parser error text
before delivery, including fields exposed through Debug. Direct parser Error
events receive the same treatment.

Verified in `composed.rs` and `stream_process.rs`: managed projection and parser
diagnostics that could contain upstream tool IDs are suppressed; fixed projection
counters and stream shape summaries remain. Managed summaries do not retain
upstream request IDs, and Responses frame event names are omitted. The stream
runner selects receiver closure while processing a managed response, so dropping
the receiver closes a silent HTTP stream without waiting for another SSE chunk
or idle timeout. Dropping the initial request future also cancels pending I/O.
Managed parsing checks terminal events and rejects invalid or incomplete tool
calls before exposing them for execution. The Responses parser reconciles its
final text snapshot with streamed deltas, emits only any missing suffix and
rejects conflicts. When an error follows visible text the client saves both the
partial answer and its diagnostic card.

The cloud diagnostic copy action uses an allowlisted, versioned record. It
contains the failure category and phase, observation time, desktop version,
safe model ID, active protocol, HTTP status and validated gateway request ID
when available. The copy action excludes raw bodies, prompts, credentials,
tool arguments, private reasoning, provider routes and channel details.

`tests/managed_openai_test.rs` uses synthetic loopback HTTP/SSE fixtures derived
from the pinned upstream tests. It checks actual received request counts,
redirect target isolation, server-observed socket closure, text/tools/usage and
sentinel-free DEBUG logs/errors alongside the original BYOK regression suite.
These checks establish client/provider behavior only; they do not establish
whether a gateway or supplier retries a request.

## Managed invocation lifetime

Active credential refresh and model-catalog reads recover transient account
transport/status failures within the original grant identity. Login, activation,
logout, payment and other mutations do not inherit a blanket POST retry policy.
Refresh starts are bounded to 20 seconds from the first token attempt, below the
gateway's 30-second rotation replay window; an ambiguous request that has already
used that window is not replayed. Catalog recovery has its own finite read budget
and resolves current credentials for that same grant before another GET. A failed
credential preflight terminates the catalog attempt rather than starting nested
refresh budgets. Logout, replacement and absolute session expiry cancel recovery;
an old caller cannot decode, invalidate or adopt a replacement account.
During initial manager construction, user Stop retains the existing deferred
cancellation behavior until the bounded credential setup returns; it does not
start inference after that cancellation. Once the manager is running, its retry
waits and HTTP calls are cancelled with the turn.

The adapter and factory retain fixed authentication, model-policy, binding,
protocol, storage and transient-service classifications. A generic supplier 401
or the older catch-all authentication string is not proof of native logout.
Only confirmed native session failures show sign-in guidance. Supplier/channel
failover and translation of supplier failures belong to the gateway; the desktop
does not choose channels or expose their credentials. The UI retains spinner and
Stop behavior during recovery, preserves historical diagnostic metadata, and
reserves wallet actions for the exact native insufficient-balance classification.
An existing manager still finishes when its grant lifetime is revoked; the
account panel observes the durable reauthentication state. This cancellation
path does not reinterpret user logout or account replacement as a provider error.

`openh3-app/src/services/managed_account.rs` adapts the AI domain's
`ManagedCredentialResolver` to `CloudAccountService`; AppServices is the sole
assembly point. The factory recognizes a managed row before decrypting a BYOK
key. The account resolver checks the verified catalog and the enabled provider
row together. An unavailable model or invalid protocol leaves the history
readable and stops the turn. There is no fallback to another model.

At the start of a managed turn, `PreparedAgentTurn` holds the engine reservation
and the verified selection through the history source stamp. The first request
consumes the permit and releases it before waiting for a network response.
An idle engine can adopt a new protocol, limits or capabilities for the same
model without changing the conversation ID, workspace or prior message sources.
Quote changes do not reconfigure the engine. Later tool calls and approvals
stay on the pinned protocol. If permission changes, the operation stops safely
and a later user turn can continue from the persisted checkpoint.

The managed provider is passed separately from `AionrsResolvedConfig`. The
configuration and in-process `CliArgs` contain a nonsecret resolver placeholder
and an inert loopback URL. The private credential is resolved afresh for every
`LlmProvider::stream`, retaining the original local owner and provider ID.
Verified in pinned `aion-config/src/config.rs::resolve_api_key`: an explicit
CLI key wins before project/config/environment/OAuth resolution. The injected
provider uses only the account resolver's issuer and key; it never constructs
the ordinary provider or `RecoveringProvider` for a managed row.

Verified in pinned `aion-agent/src/spawner.rs`: native children share the injected
provider and `spawn_fork` can override the request model. The managed boundary
rejects a request whose actual model differs from the bound verified model before
credential resolution or network I/O. It never substitutes another model.

The managed SSE adapter in `aion-providers/src/stream_process/managed.rs`
validates the response before reporting completion to the engine. Chat can end
with `[DONE]` or a finish reason followed by clean EOF. Responses requires a
valid terminal event. Invalid JSON frames, missing terminals, empty text-only
replies, reasoning-only replies and incomplete tool calls produce a terminal
error. Fragmented tool arguments are assembled by call and must form a JSON
object. An explicit `{}` is a valid argument object. The adapter withholds
tool calls until it has validated the terminal event, so a trailing error
cannot trigger a write.
Valid tool follow-ups, compaction and intentional finalization remain separate
potentially billed requests. Managed automatic compaction summarizes only
earlier completed turns, keeps the current turn's image and tool blocks and
requires a nonempty completed summary. A failed summary stops the turn before
the next model request. BYOK keeps its original compaction behavior.

The account service's generation-scoped watch subscriptions share a narrow gate
with local invalidation. The gate covers only local database work and never
waits for refresh/network. Logout cancels the exact removed generation before
remote revocation. Corrupt credentials, authenticated account-service failures,
self-device revoke (direct or verified), and matching password recovery use the
same handoff. A delayed old invalidation cannot cancel a replacement account.
The manager selects cancellation around the whole engine turn, including tool
approval; cloned providers also select it around resolution and stream delivery.
User cancellation drops the receiver, closing silent upstream HTTP work.
The pinned `aion-agent` crate is also vendored at the same v0.2.11 commit with a
narrow opt-in `AgentBootstrap::structured_children` seam. Verified in vendored
`aion-agent/src/bootstrap.rs` and `spawner.rs`: managed managers enable concurrent
`join_all` ownership of native Spawn child futures; dropping a parent turn drops
all its children and their receivers, including silent streams. Results preserve
input order. Future turns create fresh futures, so an old child cannot be revived
by user continuation. The default false path retains BYOK's original task spawning.
The opt-in also applies when the manager resumes an existing session.
Stopping local work does not refund supplier work already accepted.

An inference HTTP 401 fails that request without replay. It does not itself
invalidate the desktop grant: the relay can forward a supplier authentication
failure, so status alone is not evidence of desktop-session revocation. Only
verified account-service authentication failures trigger that invalidation.
Generic provider health probes reject managed rows before decryption/network;
the generic model fetcher retains its existing managed-row guard.

Focused tests use synthetic local HTTP/SSE and real in-memory SQLite. They cover
actual AgentBootstrap request counts for ambiguous responses in both protocols,
successful native tool execution and continuation, native Spawn concurrent result
ordering and user-stop socket closure followed by a successful new turn, malformed
payload rejection before normalization, per-request credentials,
model override rejection, tool-approval cancellation, independent owners/device
binding, refresh/logout races, stale subscriptions and old-account invalidation.
The AppServices adapter integration observes silent response-body closure while
remote revoke is blocked, then verifies old/new billed Authorization actors and
credential-free config/session files. DEBUG log tests check secret sentinels;
BYOK recovery remains separately exercised. Separate gateway and desktop
integration checks cover catalog, wallet, payment and rendered UI boundaries;
the scoped tests above alone do not.

`services/managed/tests.rs` exercises eight text-plus-malformed-response cases:
invalid argument JSON, missing tool ID, missing arguments and broken JSON frames
in both protocols. Each returns the existing sanitized manager error after exactly
one received request. `services/managed/children_test.rs` verifies actual native
Spawn prompts, silent child socket closure on user stop, three requests across
the cancelled turn and successful continuation, and four requests for two concurrent
successful children plus their parent tool round. The cancelled child cannot accept
a late tool response after the next turn.

Validation commands for this integration (local synthetic fixtures only). Run
from `core/` so Cargo and rustfmt use `core/rust-toolchain.toml` (Rust 1.95.0):

```sh
cargo test -p openh3-system --lib provider::cloud_account
cargo test -p openh3-ai-agent --lib services::
cargo test -p openh3-ai-agent --lib services::managed
cargo test -p aion-providers
cargo test -p aion-agent --test spawn_test --test bootstrap_test
cargo test -p openh3-ai-agent --lib manager::aionrs::agent::agent_test
cargo test -p openh3-ai-agent --test factory_provider_integration
cargo test -p openh3-app --lib real_account_refresh_logout
cargo test -p openh3-app --lib services::managed_account::tests:: -- --nocapture
cargo test -p aion-providers --test managed_history --test managed_openai_test
cargo test -p aion-providers --test managed_openai_test timing:: -- --ignored
cargo clippy -p aion-providers -p aion-agent -p openh3-ai-agent -p openh3-system -p openh3-app -- -D warnings
cargo fmt --all -- --check
```

The account suite's existing Go password interoperability test requires its
separate gateway fixture and is ignored without that fixture. These scoped
checks do not replace the later full-workspace and gateway billing checks.
The upstream runtime's live `e2e` and `acceptance` targets require the explicit
default-off `live-provider-tests` feature and were not executed. The vendor delta
and attribution are recorded in `core/vendor/aion-agent/README.openh3.md`.

## Historical model source

`MessageResponse.model_source` is nullable, immutable binding/display provenance.
It never proves a gateway request, payer, charge, settlement or task total. The
actual built/reused native manager supplies the source; mutable conversation
selection and the current cloud account do not supply historical facts. Managed
bindings capture issuer/subject/provider with their original owner/generation
lifetime. BYOK records identify the resolved configured provider/model/protocol.
Unsupported backends, old history and cancelled unsent builds remain unavailable.

Migration 048 adds a separate nullable column without backfill. Generic message
insert/update and arbitrary JSON content cannot set it. Trusted owned stamps are
write-once; runtime upserts require the same source, and owned forks explicitly
copy it. Logout still clears active credentials and account subject. Historical
source grants no access to that account or its billing.

`message.sourceBound` fills the persisted user row's live source. Stream frames
carry the same typed source as history responses. Sourced tool rows use a stable
top-level identity scoped to their relay message and tool kind/raw ID, preventing
repeated raw IDs in later turns from merging earlier content. Wire/content raw
tool IDs remain unchanged for confirmations and associations; fork preserves the
top-level message identity while reminting local row IDs. Unsourced backend tool
identity behavior remains unchanged. No history badge or display redesign ships
with this contract.

## Native account panels

The shared account lifecycle owns wallet, usage, devices and catalog UI reads.
Every read and device confirmation retains its original owner, operation epoch
and read publication; replacement owners and same-account generations cannot
publish old data, errors or device results. Failed same-session refreshes retain
the original wallet observation with a stale label and its original timestamps.
Wallet quota, device limits and subscription allowances remain separate exact
strings. Usage filters and pagination expose the actual gateway log page and
completeness; an empty page never establishes zero spending or a task total.

Device removal uses the existing purpose-bound proof form and refreshes the
authoritative list after confirmation. Official catalog rules are display-only
quotes. The selection follows a supported protocol change on the same model
under the same grant. Withdrawal requires deliberate selection. Official selection is
separate from BYOK and cannot be restored by assistant defaults. Managed rows
have account controls instead of generic edit, delete or health actions; the
direct generic editors also reject them.

Message headers display their immutable historical source, original model and
protocol, including unknown legacy history. Official text and error tips provide
manual account/wallet controls and BYOK guidance without restarting work or
classifying generic supplier errors as proven financial failures. Source alone
still supplies no request association or task cost. Native purchase options show
exact money, currency, credited quota and version before deliberate purchase.
Retries retain their original key and terms. Ambiguous creates do not start a
second order. Browser checkout needs a second deliberate click. Signed checkout
URLs are transient handoff material, removed before retaining orders. Login,
payment and return navigation never resume conversation work.

## Verified tool capability

The verified catalog capability is checked under the original grant when binding
a managed provider and before each model request. Models without tools use the pinned
engine's existing empty allow-list policy, controlling definitions and execution.
Children inherit it (verified: `core/vendor/aion-agent/src/spawner.rs`). BYOK keeps
its existing bootstrap policy. An observed capability change fences an existing
binding before supplier I/O. A model without tools cannot continue saved tool history.
Core preserves that history and returns `USER_LLM_PROVIDER_TOOL_CAPABILITY`, asking
the user to select a tools-capable model or start a new conversation. It never
silently removes old tool messages or infers other requests' financial outcomes.

### Media input in a managed conversation

The gateway must explicitly advertise both `text` and `image` for the same
model and accept that protocol's image content. The client accepts the two
values in either order alongside other verified inputs. The tool permission is independent. A text-only grant
never uploads pixels from the user's attachment to the inference endpoint.
The model may request local `ReadDocument` OCR for text if tools are allowed.
The composer displays the last known limitation and checks the catalog again
when the user attaches a picture.

Ordinary managed conversations with image permission attach verified PNG,
JPEG, WebP or GIF input directly. The combined image file limit is 20 MiB per
message. The native send path only reads resolved attachments submitted with
that message. It never treats a path written in the prompt as an upload.
Chat uses `image_url` and Responses uses `input_image`. If a later grant
removes image permission, ordinary conversation history containing image
blocks stays intact and the next inference is blocked. Explicit media creation
sessions keep reference files on the media path and withhold them from chat
vision, including calls made by child agents.

The account catalog request advertises media input support. Each new turn uses
the current protocol and grants. Chat Completions accepts WAV, MP3 and PDF
when enabled. Responses can also handle additional audio and file types and
request video frames and audio through the client. Attachments submitted
natively bypass local preview processing. For other supported types, the
client can send bounded excerpts from the attached files. It never uses a
file name in the prompt to authorize access. Video continuation calls use
the original model and recheck its grant before dispatch.

The managed history projection pairs each tool result with its originating
call within the same assistant round, including parallel calls and out-of-order
results. It retains errors and excludes private reasoning from user text.
History that cannot be projected safely fails before inference. The user can
finish pending work or start a separate conversation without modifying the
original history.

## Build and deployment operations

Use the committed Bun lock with Bun 1.3.3 and Node 24.22.2. The validated dependency
set uses Electron 37.10.3 and better-sqlite3 12.8.0 (Electron ABI 136). An install
wrapper's zero exit does not prove native loading; run an actual Electron probe
or application. Core pins Rust 1.95.0; patched aion crates retain v0.2.11 commit
`8e61a90329fa9f67c4fdf7e97fe02c24dba33f75`.

```sh
bun install --frozen-lockfile
cd core
cargo +1.95.0 build -p openh3-app --bin openh3-core --offline --locked -j 1
cargo +1.95.0 test --workspace --offline --locked -j 1
cd ..
bunx tsc --noEmit
bun run package
```

`package` is an electron-vite build, not signing, an installer or release packaging.
Release packaging uses separate `dist:*` scripts. Isolated builds must not inherit
Sentry upload credentials or embedded provider keys. Gateway pins Go 1.26.10 and
its web package pins Bun 1.4.4 (the committed lock resolves Rsbuild 2.1.6). Build
normal `web/` assets from its committed lock (`bun install --frozen-lockfile`,
`bun run build`) before `go build .`, because the daemon embeds `web/dist`.

Core opts in with `OPENH3_CLOUD_ACCOUNT_ENABLED=1` and a trusted root HTTPS
`OPENH3_CLOUD_ACCOUNT_ENDPOINT` without credentials, query or fragment.
`OPENH3_CLOUD_ACCOUNT_ALLOW_LOOPBACK_HTTP=1` is a development loopback exception,
never LAN HTTP or a TLS bypass. Set exact WebUI origins in
`OPENH3_CLOUD_ACCOUNT_TRUSTED_ORIGINS`. Main creates the private Core capability;
never place it in renderer configuration. `OPENH3_BACKEND_BIN` selects an intended
local Core binary for development validation.

Gateway requires `OPENH3_NATIVE_ACCOUNT_ENABLED=true` and administrator-verified
`OPENH3_NATIVE_INFERENCE_CONFIG`: exact model ID/protocol, text input, tool
capability, context/output limits, compatibility version and evidence, plus bounded
request bytes, concurrency, deadline and a longer slot lease. Duplicate IDs in two
protocols remain listed but unselectable (`ambiguous_model_protocol`). Never infer
support from names or supplier lists. Configure ordinary channels and mature
pricing through New API independently of this client.

Keep stable strong gateway `SESSION_SECRET`, `CRYPTO_SECRET`, database/Redis
credentials and Core's `OPENH3_ENCRYPTION_SECRET` (or its persisted encryption
root) in deployment secret storage, outside logs/bundles. This encryption root is
distinct from Core's `JWT_SECRET` signing secret. Do not rotate or regenerate it
independently of the encrypted data and its recovery plan. Primary `SQL_DSN`, optional separate
`LOG_SQL_DSN` and Redis must identify the intended environment. Gateway automatic
migrations add desktop session/token linkage, native auth flows and top-up terms.
Core migrations 046–048 add managed ownership, encrypted accounts and immutable
message source. Back up primary/log databases, settings and encryption material
before upgrade; test restoring them together.

Every gateway instance must use synchronous accounting. Before enabling native
wallet/inference, stop admission, drain outstanding work and old batch queues,
then disable `BatchUpdateEnabled` everywhere. A new instance's setting does not
drain old queues. Mature trust-quota admission can still permit debt; there is no
zero-overdraft guarantee. Refunds may complete asynchronously. Slot release is
not a committed-refund receipt, and fixed leases cannot ensure remote cancellation
through SQL/scheduler stalls. Usage timestamps mark observation start, not a
settlement watermark. Native ClickHouse usage is explicitly unsupported.

Configure mail through existing gateway SMTP server, port, sender, account/token
and SSL/STARTTLS settings, with certificate verification. Unverified registration
email is not bound. Native passkey-only policy remains explicitly unsupported;
never downgrade it to password-only authentication.

EpayV1 requires compliance confirmation, HTTPS PayAddress/callback, merchant ID/key,
synchronous accounting and TLS verification. Configure bounded amount options,
alipay/wxpay/qqpay methods, ordinary discounts, price and quota conversion. Publish
`/api/payment/native-epay/notify` and `/payment/native-epay/complete`. Exact signed
callback and bounded read-only single-order query precede first credit. Existing
TopUp is the sole credit authority; postcommit log/cache effects are separate.
Original owner, money, currency, quota and versions are immutable. Duplicates and
out-of-order events cannot credit twice. Local expiry does not cancel checkout:
late verified payment can credit the original owner. The synthetic 73.00 CNY /
5,000,000 quota fixture does not prescribe production conversion.

For rollback, stop new native work/payments, drain accepted work/callbacks, and
revoke affected sessions through supported gateway controls. Do not drop linkage
or terms, or restore only one database while callbacks can arrive. Keep migrated
backups and reconcile paid orders/wallets before restoring service. Offline
disconnect removes the local grant immediately; remote revocation can remain
unconfirmed and needs an authorized-device check. Historical source grants no
access to a former account or wallet.

Local integration uses fresh Core/Electron state, actual native routers, separate
primary/log SQLite, dedicated Redis DB15, synthetic suppliers and a locally
trusted TLS payment fixture. Only the physical checkout opener is replaced.
Runtime memory can resolve outside userData, so isolation also checks global and
project config and generated project paths. Real SMTP/provider behavior, public
HTTPS, payment reconciliation, signed packaging, backups and operational rollback
need environment validation. Local fixtures do not certify production readiness
or live payments.
