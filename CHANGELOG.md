# Changelog

## 0.3.0 - 2026-12-26

- Serialize turns per freecode account and retry `409 workspace_turn_busy`
  after exponential back-off.
- Persist one base project per account and map each Magpie session to an
  isolated chat inside it, avoiding freecode's daily project-creation limit
  while keeping cross-session context isolated.
- Send only new message tails for an existing session chat, using persisted
  hashes instead of storing message content.
- Atomically store account/chat mappings in
  `~/.cache/magpie/plugin-store-freecode.json` with a cross-process file lock.
- Recreate missing or archived plugin chats once without guessing ownership
  from project names.
- Cancel a chat turn that was already accepted by freecode only when this
  plugin's request is aborted or times out.
- Compact prompts before dispatch to stay below freecode's 16,000-character
  upstream limit while preserving system boundaries, the newest turn, and
  recent context, with surrogate-safe clipping and a hard output invariant.
- Advertise the bridge's honest 4,096-token context limit.
- Map authentication expiration to `401` with `X-Magpie-Sign-In: expired`,
  preserve other upstream error statuses, and pass through real token usage.
- Add regression tests for login, chat, project/chat persistence, concurrency,
  aborted-queue safety, cancellation, `workspace_turn_busy`, compaction and
  surrogate fuzzing, polling error classification, session delta/restart,
  archived-chat recovery, quota exhaustion, expiration, streaming, and offline
  model fallback.

## 0.2.0 - 2026-12-26

- First working local provider with cookie sign-in, two models, project
  creation, prompt polling, usage display, and OpenAI-compatible responses.
