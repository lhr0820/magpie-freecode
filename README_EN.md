# magpie-freecode

An unofficial [freecode.sh](https://freecode.sh) provider plugin for
[Magpie](https://usemagpie.ai). It reuses an existing browser session cookie and
does not require an API key.

Models exposed:

- `freecode/free` — DeepSeek 4.1 Flash 12-14
- `freecode/muse-ember` — Muse Ember 1.1

## Install

```powershell
magpie plugin add github:lhr0820/magpie-freecode
magpie plugin on freecode
magpie plugin login freecode
```

or, after the npm package is published:

```powershell
magpie plugin add npm:magpie-freecode
```

## Sign in

Open <https://freecode.sh> in a regular browser, sign in, open DevTools → Network,
copy the complete `Cookie` request header from any request to
`auth.freecode.sh`, and paste it into `magpie plugin login freecode`. A bare
`__Secure-freecode.session_token` value is also accepted.

## Verify

```powershell
magpie providers
magpie provider show freecode
magpie provider test freecode free
magpie provider test freecode muse-ember
magpie provider test freecode free muse-ember
```

## Implementation notes

- Each account creates one `magpie-freecode chat` base project on first use and
  reuses it afterward, avoiding freecode's daily project-creation limit. Each
  Magpie session maps to an isolated chat inside that project, and subsequent
  turns in the same session send only newly added messages. Probe requests
  without a session ID use an ephemeral chat.
- Account-to-chat mappings live in `~/.cache/magpie/plugin-store-freecode.json`.
  The file contains only account hashes, project/chat IDs, and message digests,
  never cookies, raw session IDs, or message bodies. Updates use a file lock and
  atomic replace so mappings survive Magpie restarts. Deleting this file causes
  the next run to create a new base project.
- Requests are serialized per account. `409 workspace_turn_busy` is retried with
  capped exponential back-off. Only an accepted turn started by this plugin is
  cancelled on abort or timeout; other projects are never stopped.
- Prompts are compacted to 15,900 characters to stay below freecode's
  16,000-character limit. System start/end, the latest turn, and recent context
  are retained, with explicit truncation markers.
- The bridge advertises a 4,096-token context limit because it cannot preserve
  arbitrary long context through freecode's web prompt endpoint.
- Responses use the OpenAI Chat Completions schema. Streaming is compatible but
  buffered: the full upstream reply is collected before SSE chunks are emitted.
- Client-side OpenAI tool calls are not bridged. Internal freecode project tools
  are not exposed as `tool_calls`.
- Authentication expiry becomes HTTP `401` with `X-Magpie-Sign-In: expired`.

If freecode reports `workspace_creation_rate_limited` on the very first request,
the network has exhausted its daily project allowance. Retry after freecode's
daily reset; once the state file exists, the plugin does not create new projects.

## Development

```powershell
bun run test
bun run build
bun run pack:check
```

Tests use local mocks and never read a real cookie or spend freecode quota.

## License

[MIT](./LICENSE)
