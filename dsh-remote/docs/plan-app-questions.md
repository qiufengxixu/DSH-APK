# Patch plan — `ask_user_question` answer panel + public `https://` host support

Read-only analysis of the Expo SDK 58 / RN 0.88 app in `app/`, plus the wire contract it must
speak to (`plugin/`). Nothing under `app/` was modified.

| Item | Verdict |
|---|---|
| (A) `ask_user_question` | **Gap is real but small.** The host never sends questions today (`plugin/src/net/service.mjs:26` → `problemQuestions: false`), yet the app already ships a complete multi-question card (`app/src/components/approval-card/approval-card.tsx`: radios, checkboxes, custom text, paging). Work = wire contract + store plumbing + one sheet + one mapper. |
| (B) public `https://` URL | **Already accepted by the connection layer.** `https://foo.trycloudflare.com` normalises cleanly and is covered by an existing test (`app/src/lib/__tests__/pairing.test.mjs:62`). Real blockers are elsewhere: no host-side handover of the URL, SSE token in the query string, `http://` to a public host is silently allowed, path-prefixed proxies rejected, self-signed certs unsupported. |

---

## 1. Connection layer: how the Host address is entered, validated, normalised, stored

### Entry points
- Manual field: `app/src/app/index.tsx:260-273`
  ```tsx
  <Input label="Host 地址" placeholder="http://100.x.y.z:8790 或局域网 IP"
         value={baseUrl} onChangeText={...} keyboardType="url" ... />
  ```
- QR scan → `handleBarcode` `app/src/app/index.tsx:175-198`.
- Deep link `dshremote://pair?…` → `app/src/app/pair.tsx` forwards params to `/`, which rebuilds a
  synthetic pairing URI (`app/src/app/index.tsx:50-59`) — note it forwards only `u`, `c`, `alt`; `h`/`n`
  are dropped (cosmetic, unrelated to these defects).

### Validation / normalisation
Single chokepoint: `tryNormalizeBaseUrl` — `app/src/lib/pairing.ts:68-102`.

| Question | Answer (file:line, quote) |
|---|---|
| Scheme allow-list? | Yes, but it is **http + https**, not http-only: `pairing.ts:87` `if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;` and `pairing.ts:78` `if (explicitScheme && !/^https?$/i.test(explicitScheme[1] ?? '')) return null;` (so `ftp://` dies, `https://` lives). |
| Forced `http://` prefix? | Only when the input has **no** scheme: `pairing.ts:79` `if (!/^https?:\/\//i.test(raw)) raw = 'http://' + raw;` |
| Regex? | One scheme regex plus a `URL` parser — no host/IP regex, so DNS names are fine. |
| Port requirement? | **None.** `pairing.ts:91-94` validates only that a *present* port is 1…65535; `https://foo.trycloudflare.com` (implicit 443) passes. Nothing in `app/src` hardcodes `8790` outside error copy and test fixtures. |
| URL parser that rejects `https://foo.trycloudflare.com`? | No. But it rejects **paths**: `pairing.ts:95-99` strips `/v1` and `/pair`, then `if (path) return null;`. It also rejects userinfo (`:89`) and query/hash (`:90`). |
| Rebuild | `pairing.ts:100-101` returns `protocol + '//' + host + (port) + path`, i.e. lowercase scheme, IPv6 brackets preserved, **no trailing slash**. |

`tryNormalizeBaseUrl` is also re-run at every boundary, so an unnormalised string cannot leak:
`client.ts:110` `this.baseUrl = normalizeBaseUrl(options.baseUrl);`, `client.ts:202`,
`store.ts:506-507`.

### Storage
- URL + device identity in AsyncStorage, token in SecureStore — `app/src/lib/config.ts:18-19` keys
  `dshremote_token` / `dshremote_connection_v1`; `config.ts:61-87` load/save; `config.ts:67-68` persists
  `baseUrl` **verbatim** (no re-normalisation, no scheme downgrade). `StoredConnectionMeta` at
  `app/src/lib/types.ts:546-552`.
- Display: `pairing.ts:175-178` `displayBaseUrl` strips the scheme, so settings shows
  `foo.trycloudflare.com` and hides whether it is http or https (`app/src/app/settings.tsx:192`).

### Where https is *not* yet first-class (copy only, no logic)
`app/src/app/index.tsx:123` `'请输入 Host 地址，例如 http://192.168.1.23:8790'`;
`app/src/app/index.tsx:262` placeholder; `app/src/app/index.tsx:313-316`
`支持局域网直连与 Tailscale 远程连接 / 远程连接前，请先在手机打开 Tailscale`;
`pairing.ts:108` same error string; `app/src/app/settings.tsx:280` `'局域网 / Tailscale · HTTP + SSE'`;
`errors.ts:43` `'无法连接 Host，请检查局域网或 Tailscale 连接'`.

**Conclusion for (B) part 1:** no client-side scheme restriction blocks `https://<domain>`; the app can
pair with a public URL **today** by typing it. Only user-facing copy assumes Tailscale.

---

## 2. Pairing / QR payload

### Exact shape
Documented at `app/src/lib/pairing.ts:5-8` and `docs/protocol.md:29-37`:

```
dshremote://pair?u=<url-encoded baseUrl>&c=<6 digits>&h=<hostId>&n=<hostName>[&alt=<url-encoded alt>]
```

Builder: `pairing.ts:114-121` (`buildPairingUri`) — order `u, c, h, n, alt`.

### Parsing
`parsePairingUri` `pairing.ts:128-172` accepts three encodings, all order-independent:
1. **JSON** (`:132-152`): `u|baseUrl|url|host|base_url`, `c|code|pairingCode`, `h|hostId`,
   `n|hostName|name`, `alt|altBaseUrl`.
2. **URI** (`:154-168`): same keys via `parseQueryString` (`:41-54`).
3. **Bare URL** (`:170-171`).

`PairingInfo` (`:11-22`) carries **exactly two candidates**: `baseUrl` and optional `altBaseUrl`
(`:146-147`, `:165-166`, de-duped against `baseUrl`).

### Selection / fallback
`app/src/lib/store.ts:510-573`:
```ts
// One QR carries both networks: Tailscale first when available, then the LAN fallback.
const candidates = altBaseUrl && altBaseUrl !== baseUrl ? [baseUrl, altBaseUrl] : [baseUrl];
```
Loop at `:515-573`; it fails over only for transport errors — `:570-572`
`if (index === candidates.length - 1 || !isApiError(error) || (error.code !== 'network' && error.code !== 'timeout')) break;`
so a wrong pairing code never burns two lockout attempts. The winning address is what gets persisted
(`:542-548`), so a LAN success is remembered instead of the tailnet one.

### Can a public URL be added as another candidate?
**Yes, without breaking old flows**, three tiers of effort:
1. **Zero app change (works today):** host puts the public URL in `alt` and the local/Tailscale URL in
   `u`. Current app tries `u` then `alt`; both are normalised through the same function, so `https://` in
   `alt` is fine. Older apps ignore an unknown `alt` entirely (`parseQueryString` returns a plain map;
   `parsePairingUri` reads only known keys).
2. **Small app change (recommended):** add `alt2` (and JSON `alts: string[]`) so a single QR can carry
   LAN + Tailscale + public. Backward compatible both ways: old apps ignore the extra key
   (`pairing.ts:154-168` reads a fixed key list), new apps against an old host simply get no `alt2`.
3. Host-side reality check: `docs/protocol.md:34` explicitly says `alt` no longer carries a public
   tunnel address, and `docs/remote-access.md:3,41-45` records that the plugin dropped
   `cloudflare`/`publicUrl`. So today **nothing** hands a public URL to the app — see §9.

⚠️ Cost of extra candidates: each attempt uses the default 20 s deadline (`client.ts:91`
`DEFAULT_TIMEOUT_MS = 20_000`, applied at `store.ts:524-528`). Three candidates = up to 60 s of spinner
before an error. Add a short `GET /v1/health` probe (≈4 s) for non-primary candidates, or pass a
per-attempt `timeoutMs`, before extending the list.

---

## 3. SSE + REST plumbing

### REST
`RemoteClient.request` — `app/src/lib/client.ts:151-191`:
```ts
const headers: Record<string, string> = { Accept: 'application/json' };
if (this.token) headers.Authorization = 'Bearer ' + this.token;      // :154
...
if (response.status === 401 || response.status === 403) { this.emit('unauthorized', ...); throw ... }  // :162-165
```
- URL join: `client.ts:93-95` `baseUrl.replace(/\/+$/, '') + path`.
- Deadline covers body, not just headers: `app/src/lib/http.ts:4-31` (`Promise.race` + `AbortController`,
  rejects `ApiError(0,'timeout','请求超时')`).
- Error envelope → `ApiError(status, code, message, details)`: `client.ts:167-184`, class in
  `app/src/lib/errors.ts:4-16`, Chinese mapping in `errors.ts:28-48`.
- Pairing is the one unauthenticated call: `client.ts:196-237`.

### SSE
`app/src/lib/sse.ts` is XHR-based (`:124`, `:132-135`), because RN has no `EventSource`.
- Endpoint + auth: `sse.ts:308-311` `return baseUrl + '/v1/events' + separator + 'token=' + encodeURIComponent(token);`
- Reconnect 1 s → 30 s with jitter (`:252-264`), 45 s idle watchdog (`:54`, `:282-290`),
  401/403 is fatal (`:148-154`), fatal SSE codes at `:57` `['unauthorized', 'protocol-unsupported']`.
- Wiring: `client.ts:363-386` `connectEvents()` → `SseConnection` → `dispatchSseMessage`.

### Event typing and dispatch
- Event bus types: `client.ts:47-75` `interface ClientEvents` (approvals at `:60-64`).
- Decode + route: `client.ts:394-474` `dispatchSseMessage` — one `switch (message.event)`; unknown
  events fall through to `default` and are ignored (`:468-472`, protocol §7).
- Store subscription: `app/src/lib/store.ts:376-486` `attachClient` (`next.on('approval', …)` at `:449`,
  `next.on('approvalResolved', …)` at `:450-455`).
- Pure reducers: `app/src/lib/state-updates.ts` (`mergeApproval` `:200-207`, `removeApproval` `:210-212`).
- Render projection: `app/src/lib/transcript.ts` (`approval/asked` `:677-705`, `approval/decided`
  `:707-746`, item union `:107-144`).

### Where a new event type gets registered (exact list)
| Concern | File:line |
|---|---|
| Types (`Question`, payloads, capability) | `app/src/lib/types.ts:417-434` (next to `Approval`), `:48-59` (`Capabilities.problemQuestions` already exists at `:52`) |
| ClientEvents key | `app/src/lib/client.ts:60-64` (`approval` / `approvalResolved` block) |
| Dispatch case | `app/src/lib/client.ts:447-455` (immediately after `approval.resolved`) |
| REST methods | `app/src/lib/client.ts:340-348` (next to `approvals()` / `answerApproval()`) |
| Store state | `app/src/lib/store.ts:128-142` (`RemoteState`), `:144-159` (`createEmptyCurrent`), `:741-755` (stage on `openSession`) |
| Store reducers | `app/src/lib/store.ts:353-374` (`stageApproval` / `resolveApprovalById`) |
| Store subscriptions | `app/src/lib/store.ts:449-455` |
| Store action | `app/src/lib/store.ts:893-905` (`answerApproval`) |
| Pure merge/remove | `app/src/lib/state-updates.ts:200-212` |
| Error copy | `app/src/lib/errors.ts:28-48` (add `question-gone`) |
| Transcript items | `app/src/lib/transcript.ts:107-144`, `:677-746` |

---

## 4. Existing approval UI — the analogue to copy, end to end

```
host  --SSE approval.request-->  RemoteClient.dispatchSseMessage        (client.ts:442-446)
      --> store.stageApproval                                          (store.ts:353-367)
      --> state.approvals[] + current.pendingApprovals[]               (store.ts:136-137; types.ts:511)
      --> session/[id].tsx: `const pendingApproval = pendingApprovals[0]` (session/[id].tsx:131)
      --> <ApprovalSheet/> inside the absolute footer                  (session/[id].tsx:246-254)
      --> beautiful/approval-card.tsx  (radio pair + 确认选择)          (approval-sheet.tsx:12-25)
tap   --> answer('allow'|'reject')                                     (session/[id].tsx:194-201)
      --> store.answerApproval                                         (store.ts:893-905)
      --> client.answerApproval  POST /v1/approvals/:id {decision}     (client.ts:345-348)
      --> resolveApprovalById (local removal)                          (store.ts:369-374)
host  --SSE approval.resolved--> resolveApprovalById (also clears desktop answers) (client.ts:447-455, store.ts:450-455)
```

Key details worth copying verbatim:
- **Two lists, one source:** `state.approvals` (all sessions, survives session switches) and
  `state.current.pendingApprovals` (only the open session, filtered at `store.ts:741-743`), both fed by
  the same `mergeApproval`. `openSession` stages pre-existing ones at `:744-755`.
- **Submit state is local, not global:** `setAnswering(id)` → `submitting` prop → spinner + disabled
  options (`approval-sheet.tsx:21-23`, `beautiful/approval-card.tsx:24,36,39`).
- **Gone handling:** `if (isApiError(error) && error.code === 'approval-gone') { resolveApprovalById(id); return; }`
  (`store.ts:898-902`) — the desktop answered first, so drop the card instead of showing an error.
- **Blocking UI lives in the footer overlay; history lives in the transcript.** `message-list.tsx:148-150`
  hides undecided approvals from the scroll list
  (`if (item.kind === "approval") return item.approval.outcome !== undefined;`) and
  `ApprovalHistoryCard` (`components/chat/approval-history.tsx:16-35`) renders decided ones via
  `ToolApproval` (`components/tool-approval/tool-approval.tsx:285-511`).
- **Card primitive already covers structured questions:** `components/approval-card/approval-card.tsx`
  `ApprovalCardQuestion` (`:52-64`) = `{ id, title, description?, options?, multiple?, autoAdvance?, allowCustom?, customPlaceholder? }`,
  rendering `RadioGroup` (`:348-366`), `Checkbox` (`:324-347`), free-text `Input` (`:369-391`), paging
  dots + submit (`:505-555`). Its docstring at `:225-228` is literally "a few questions one at a time".
  It is currently **unused** — `components/approval-card/index.ts` exports it, but no file under
  `app/src` imports it (the chat screen wires only `beautiful/approval-card.tsx`).

---

## 5. Composer / message list, and where a pending-question card must go

### Layout facts
`app/src/app/session/[id].tsx:206-327`:
- `BlurTargetView` → `MessageList` (`:227-241`) with `bottomInset={footerHeight}` (`:229`).
- Footer overlay, absolutely positioned, measures itself into `footerHeight` (`:243`
  `onLayout={event => setFooterHeight(event.nativeEvent.layout.height)}`), containing in order:
  1. `TaskPanel` (`:244`),
  2. a second measuring wrapper → `controlsHeight` (`:245`),
  3. `ApprovalSheet` when pending (`:246-254`),
  4. `Composer` (`:255-266`).
- `MessageList` is an **inverted** FlatList that reinterprets the inset as `contentContainerStyle`
  padding (`components/chat/message-list.tsx:175,185` `paddingTop: bottomInset + 8`), so anything rendered
  in the footer is never covered by rows and stays visible while the user scrolls.

### Insertion point (exact)
Insert the question card **immediately before the approval block at `session/[id].tsx:246`**, i.e. inside
the `controlsHeight` wrapper (`:245`), before `{pendingApproval ? (<ApprovalSheet …>) : null}`:

```tsx
{pendingQuestion ? (
  <QuestionSheet
    question={pendingQuestion}
    submitting={answeringQuestion === pendingQuestion.id}
    remaining={pendingQuestions.length}
    onSubmit={(answers) => void answerQuestion(answers)}
    onDecline={() => void answerQuestion(undefined)}
  />
) : null}
{pendingApproval ? (<ApprovalSheet … />) : null}
```

Why here and not in the list:
- The list is virtualised and inverted; a card in `data` would scroll away and be re-created on every
  event (`key={sessionId + ':' + visit}` at `:230`).
- The footer already participates in `footerHeight`/`controlsHeight`, so no new measuring code is needed;
  the card automatically pushes the transcript up.
- Precedent: the same slot already hosts the approval sheet and `TaskPanel` (`:244`).

Height discipline: a multi-question card can be tall. Bound it like the task board —
`app/src/lib/chat-layout.ts:1-5` `taskPanelMaxHeight(viewportHeight || windowHeight, headerHeight, controlsHeight)`
and wrap the question body in `ScrollView` with `nestedScrollEnabled` (pattern at
`components/chat/task-panel.tsx:20` and `beautiful/approval-card.tsx:16`). Keep `TaskPanel` collapsed while
a question is pending so the composer stays reachable.

Precedence rule: a pending question wins over a pending approval (the question blocks tool execution
entirely); show `1 / N` when both exist (`ApprovalSheet` already does this, `approval-sheet.tsx:23`).

---

## 6. Build / packaging

| Fact | Evidence |
|---|---|
| Scripts | `app/package.json:49-58`: `start`, `android` (`expo run:android`), `ios`, `web`, `typecheck` (`tsc --noEmit`), `test` (`node --test "src/lib/__tests__/*.test.mjs" "…*.test.ts"`), `lint` (`expo lint`), `voice:prepare`. **No `export` script.** |
| Entry | `package.json:4` `"main": "expo-router/entry"`. |
| Versions | `package.json:10,30` `expo ~58.0.23`, `react-native 0.88.1`; installed `expo 58.0.23` / RN `0.88.1`. |
| App config | `app/app.json`: `version 0.1.24` (`:5`), `scheme "dshremote"` (`:6`), `android.package "dev.dsh.remote"` (`:19`), `android.versionCode 24` (`:20`), `newArchEnabled true` (`:10`). |
| Cleartext | `app.json:41-48` `expo-build-properties` → `android.usesCleartextTraffic: true`. Additive: it permits http, it does **not** restrict or block https. |
| `jsEngine` | **Absent from `app.json`.** Expo's resolver is `(expoConfig.android?.jsEngine ?? expoConfig.jsEngine) !== 'jsc'` (`node_modules/expo/node_modules/@expo/cli/build/src/export/exportHermes.js:122-130`) ⇒ Hermes is on by default; `jsEngine` is deprecated in this SDK. Changing it is neither needed nor advised. |
| Bundle name in the APK | RN Gradle plugin default `bundleAssetName = "index.android.bundle"` (`node_modules/@react-native/gradle-plugin/react-native-gradle-plugin/src/main/kotlin/com/facebook/react/ReactExtension.kt:74-77`, consumed at `…/TaskConfiguration.kt:28-32,76`). Release APKs therefore carry **`assets/index.android.bundle`**, which the repo's own verifier enforces: `tools/verify/verify-apk.mjs:187-190` `if (info.variant === 'release') require_(bundle, 'release APK is missing assets/index.android.bundle (JS bundle)')`. |
| `npx expo export` output | **Not** that path. `docs/build-android.md:100-102`: `npx expo export --platform android --output-dir dist-export --clear` then *"取 `dist-export/_expo/static/js/android/entry-*.hbc`"* — Hermes bytecode named `entry-<hash>.hbc`. The APK copy is produced by Gradle's `createBundleReleaseJsAndAssets`, or by the manual zip-replace workaround documented at `build-android.md:97-106`. |
| Metro | `app/metro.config.js:1-10` — `getDefaultConfig(__dirname)` wrapped by `withUniwindConfig({ cssEntryFile: './global.css', dtsFile: './src/uniwind-types.d.ts' })`. Nothing here changes export output or engine selection. |

No new native dependency is required for the question panel: `RadioGroup`, `Checkbox`, `Input`, `Button`,
`Disclosure` and `LoadingState` all exist already (most of them are already composed by
`components/approval-card/approval-card.tsx`).
That keeps the change JS-only — no `expo prebuild`/EAS rebuild needed beyond the normal release build, and
no new `app.json` plugin entry. If a release is cut, bump `app.json` `version` and `versionCode` (24 → 25) together.

---

## 7. Proposed wire contract for questions

Naming follows the approval precedent (`approval.request` / `approval.resolved`) rather than
`question.created`, so the dispatch switch, hub broadcast and host code stay symmetric. The client should
also accept `question.created` as an alias of `question.request` (cheap forward compatibility, same shape).

### 7.1 Capability
`GET /v1/host` → `capabilities.problemQuestions: true` when `/v1/questions` exists. Type already declared:
`app/src/lib/types.ts:52`. Host default today: `plugin/src/net/service.mjs:26` `problemQuestions: false`.
**Do not gate event handling on this flag** (older/newer hosts may omit it); use it only for an
"桌面端暂不支持" hint in settings, consistent with `docs/app-architecture.md:63`.

### 7.2 REST

```
GET  /v1/questions                  → { items: Question[] }          # optional but recommended
POST /v1/questions/:questionId      → { resolved: true, outcome: "answered" | "declined" }
     body: { requestId, answers: [ { questionId, selected: string[], custom?: string } ], declined?: boolean }
```

- Auth: `Authorization: Bearer <token>` (protocol §1.4) — no query token.
- Errors: `404/410 question-gone` when the desktop already answered or the DSH tool was cancelled;
  `409` on a conflicting duplicate answer; `429 rate-limited`; `400 invalid-argument`.
- Idempotency: `requestId` (uuid) mirrors `POST /v1/sessions/:id/prompt` (protocol §2,
  `store.ts:833` `randomUuid()`); repeating the same `requestId` returns the same outcome.
- `declined: true` (or an empty `answers` array) tells the host to resolve the DSH tool with a
  "user declined" result instead of hanging.

### 7.3 SSE

| event | data | notes |
|---|---|---|
| `question.request` | `Question` | mirrors `approval.request` (`client.ts:442-446`) |
| `question.resolved` | `{ id, outcome, answers? }` | mirrors `approval.resolved` (`client.ts:447-455`) |
| `question.created` | alias of `question.request` | accept both |

Durable history (survives reconnect, rendered after the fact) rides the existing `session.event` channel
as `question/asked` and `question/decided`, mirroring `approval/asked` / `approval/decided`
(`transcript.ts:677-746`). Without this, a reconnect only replays the snapshot and the decided question
would vanish from the transcript.

### 7.4 `Question` (tolerant, per protocol §7)

```json
{
  "id": "qst_01H8Z…",
  "sessionId": "session-…",
  "callId": "call_…",
  "tool": "ask_user_question",
  "title": "需要你的选择",
  "requestedAt": 1763000000000,
  "expiresAt": null,
  "questions": [
    {
      "id": "env",
      "question": "部署到哪个环境？",
      "header": "环境",
      "multiSelect": false,
      "options": [
        { "value": "staging", "label": "预发布", "description": "发布前验证" },
        { "value": "prod",    "label": "生产" }
      ],
      "allowCustom": true,
      "customPlaceholder": "其他环境…"
    }
  ]
}
```

Tolerance rules (all handled by one mapper, §8.1):
- `options` entries may be plain strings → `value = label`.
- `multiple` accepted as an alias of `multiSelect`.
- A single-question shorthand `{ question, header, options, multiSelect }` at the top level is lifted into
  `questions: [ … ]`.
- Missing `header`/`title` fall back to `'需要你的回答'`; missing `id` on a sub-question → index string.
- `expiresAt` is advisory: show a countdown, never auto-dismiss silently (host sends `question.resolved`).

### 7.5 Ordering vs the raw tool card
DSH exposes this as a tool, so the session stream will *also* carry `tool/call` with
`name: "ask_user_question"` and the questions in `input` (`docs/verification/e2e-report.md:63` shows it in
`request/header.tools`). Two consequences:
1. `transcript.ts` would render a raw tool card with a JSON blob — suppress it (`case "tool/call"`,
   `transcript.ts:617`) and, as a defensive fallback, derive the card from `input` when no
   `question.request` frame ever arrives (older host, or reconnect during a pending question).
2. The `tool/result` for that `callId` (`transcript.ts:635`) should fold into the question item's outcome
   rather than appear as a separate result card.

---

## 8. Files to change (A — questions)

### 8.1 Types & client
| File | Change |
|---|---|
| `app/src/lib/types.ts` | Add `Question`, `QuestionOption`, `QuestionAnswer`, `QuestionRequestPayload` (= `Question`), `QuestionResolvedPayload`, `QuestionAnswers` near `:417-434`; add `pendingQuestions: Question[]` to `CurrentSessionState` (`:502-521`, next to `pendingApprovals` `:511`). |
| `app/src/lib/client.ts` | `ClientEvents` + `question: Question` / `questionResolved: { id, outcome }` at `:60-64`; dispatch cases after `:455`; `questions(): Promise<{items: Question[]}>` and `answerQuestion(id, answers, requestId)` next to `:340-348`. |
| `app/src/lib/state-updates.ts` | `mergeQuestion` / `removeQuestion` by id, cloned from `:200-212`. |
| `app/src/lib/errors.ts` | `'question-gone': '问题已过期或已在桌面端回答'` in `CODE_MESSAGES` (`:28-48`). |
| `app/src/lib/questions.ts` **(new)** | Pure, RN-free helpers: `isQuestionLike`, `normalizeQuestion` (tolerance rules §7.4), `toCardQuestions` (→ structural equivalent of `ApprovalCardQuestion`), `toAnswerPayload` (card answers → wire array), `allAnswered`, `countdownLabel`. Testable with `node --test` like `state-updates.ts` / `transcript.ts`. |

### 8.2 Store
`app/src/lib/store.ts`
- `RemoteState.pendingQuestions` near `:136-142`; `createEmptyCurrent()` `:144-159`.
- `stageQuestion` / `resolveQuestionById` next to `:353-374` (same dual write: global list + current session).
- `attachClient` subscriptions next to `:449-455`; also reset `pendingQuestions` where `approvals` is reset
  (`:684`, `:817`).
- `openSession`: stage questions like approvals at `:741-755`; after `active.openSession(id)` (`:767`) call
  `active.questions()` to re-sync (this is the one place where approvals are *weaker* today — they are never
  re-fetched, so a reconnect can lose a pending approval; questions should not copy that bug).
- `answerQuestion(id, answers?)`: optimistic `submitting` handled by the screen; on success
  `resolveQuestionById`; on `question-gone` resolve silently; otherwise `current.error` (mirror `:893-905`).
- `RemoteActions` interface: add `answerQuestion` (`:94-125`).

### 8.3 UI
| File | Change |
|---|---|
| `app/src/components/chat/question-sheet.tsx` **(new, ~40 lines)** | Footer sheet cloning `approval-sheet.tsx:12-25`; renders `ApprovalCard` from `components/approval-card`. |
| `app/src/components/chat/index.ts` | Export `QuestionSheet` next to `:2`. |
| `app/src/app/session/[id].tsx` | `pendingQuestions` selector (`:87`); `answeringQuestion` state (`:105`); `answerQuestion` handler (`:194-201`); render before `:246` (§5). |
| `app/src/components/chat/message-list.tsx` | `case "question"` in `renderItem` (`:98-124`), `sameItem` (`:37-82`), and the visibility filter (`:146-152`) — hide undecided, show decided. |
| `app/src/lib/transcript.ts` | New item `{ kind: "question"; id; question }` in the union (`:107-144`); `question/asked`/`question/decided` cases next to `:677-746`; suppress `ask_user_question` in `case "tool/call"` (`:617`). |

### 8.4 Outline of the new sheet (reusing primitives, no new deps)

```tsx
// app/src/components/chat/question-sheet.tsx
import { useMemo, useState } from "react";
import { ScrollView, View } from "react-native";
import { ApprovalCard, type ApprovalCardAnswers } from "../approval-card";
import { toCardQuestions, toAnswerPayload } from "../../lib/questions";
import type { Question, QuestionAnswer } from "../../lib/types";

export function QuestionSheet({ question, submitting, remaining, onSubmit, onDecline }: {
  question: Question;
  submitting?: boolean;
  remaining?: number;
  onSubmit: (answers: QuestionAnswer[]) => void;
  onDecline: () => void;
}) {
  const [answers, setAnswers] = useState<ApprovalCardAnswers>({});
  const cards = useMemo(() => toCardQuestions(question), [question]);
  return (
    <View className="border-t border-border bg-background px-4 pb-2 pt-3">
      <ScrollView style={{ maxHeight: 320 }} nestedScrollEnabled keyboardShouldPersistTaps="handled">
        <ApprovalCard
          key={question.id}
          title={question.title ?? "需要你的回答"}
          questions={cards}
          answers={answers}
          onAnswersChange={setAnswers}
          status={submitting ? "submitting" : "pending"}
          submitLabel={remaining && remaining > 1 ? `提交回答（1 / ${remaining}）` : "提交回答"}
          onSubmit={() => onSubmit(toAnswerPayload(question, answers))}
          onDismiss={onDecline}
        />
      </ScrollView>
    </View>
  );
}
```

Primitive reuse map:

| Need | Existing component |
|---|---|
| Single-select options | `components/radio/radio.tsx:78` `RadioGroup`, `:215` `RadioGroupItem` |
| Multi-select options | `components/checkbox/checkbox.tsx:113` `Checkbox` |
| Custom free text | `components/input/input.tsx:134` `Input` (with `classNames.field/.input`) |
| Submit / back / next | `components/button/button.tsx:246` `Button` (`size="sm"` or `size="icon"`, `endIcon`) |
| Busy label | `components/chat/beautiful/loading-state.tsx:35` `LoadingState` |
| Card chrome | `components/approval-card/approval-card.tsx:434-608` (`rounded-2xl bg-surface p-4`, status badge, paging dots) |
| Answered-history row | `components/tool-approval/tool-approval.tsx:285-511` `ToolApproval` with `status="approved"`, `confirm="tap"` (exactly what `approval-history.tsx` does) |

Copy strings (zh-CN, consistent with the cards already shipped): title fallback `需要你的回答`,
submit `提交回答`, decline `暂不回答`, gone toast `问题已过期或已在桌面端回答`.

---

## 9. Blockers for accepting an `https://` public URL (B)

### 9.1 Not blockers (verified)
- Scheme allow-list — http/https only, https accepted (`pairing.ts:78,87`; test `pairing.test.mjs:62`
  `assert.equal(tryNormalizeBaseUrl('https://dsh.example.com'), 'https://dsh.example.com');`).
- Port — optional (`pairing.ts:91`), implicit 443 fine; nothing requires `:8790`.
- `usesCleartextTraffic: true` (`app.json:41-48`) — permits http, never blocks https.
- CORS — React Native has none; only plain SSE headers matter (proxy-side).
- TLS to Cloudflare — valid public cert, system trust store is enough.
- Redirect `http→https` — `fetch` and XHR both follow it.

### 9.2 Real blockers / work required
1. **Nothing hands the app a public URL (host-side).** `docs/protocol.md:34` states `alt` no longer carries
   a tunnel address; `docs/remote-access.md:3,41-45` records that `cloudflare`/`publicUrl` were removed from
   the plugin and that external `cloudflared` is the user's own process. Manual entry works today, but QR
   pairing cannot express "public URL" unless the plugin emits it (`alt`, or new `alt2` — §2).
   *App work if we want first-class support:* parse `alt2`/`alts` (`pairing.ts:146,165`), widen
   `store.connect` candidates (`store.ts:513`), add the short probe (§2 caveat).
2. **SSE token travels in the query string** — `sse.ts:308-311` `'/v1/events?token=' + encodeURIComponent(token)`.
   Behind a public proxy this lands in access logs, CDN analytics and `Referer`-adjacent surfaces. Options:
   (a) document and accept (equivalent to Tailscale today but now operator-visible), or (b) add a
   short-lived ticket endpoint (`POST /v1/events/ticket` → `{ ticket, expiresAt }`) and use
   `?ticket=` — host + app change, protocol bump.
3. **Plain `http://` to a public host is silently allowed.** `protocol.md:316` says cleartext is LAN-only,
   and `settings.tsx:284` promises it, but nothing enforces it. Add a pure helper
   `isPrivateHost(hostname)` (10/8, 172.16/12, 192.168/16, 169.254/16, 127/8, `::1`, `*.local`,
   `100.64/10` for Tailscale) in `pairing.ts` and, in `index.tsx:submit` (`:111-144`), require an explicit
   confirmation (or switch the error) when scheme is `http` and the host is public. This is the one
   security *regression* the feature could introduce; fix it in the same patch.
4. **Path-prefixed reverse proxies are rejected** — `pairing.ts:99` `if (path) return null;`. A proxy that
   serves DSH under `/dsh` cannot be used even though `joinUrl` (`client.ts:93-95`) and `buildEventsUrl`
   (`sse.ts:308-311`) would compose correctly. Decide: keep the restriction (document "root path only") or
   allow and preserve a normalised base path (also needs `pairing.ts:95-98` rework and tests).
5. **Self-signed / private-CA TLS fails with a bare `network` error.** RN Android trusts only the system
   store; there is no per-connection override, and `describeError` maps it to
   `'无法连接 Host，请检查局域网或 Tailscale 连接'` (`errors.ts:43`) — actively misleading for a TLS failure.
   Either support only publicly-trusted certs (recommended; Cloudflare tunnels qualify) and fix the copy,
   or add a `network_security_config` trust anchor via `expo-build-properties` (native change + rebuild).
6. **Proxy must not buffer SSE.** Server side sets `Content-Type: text/event-stream`, `Cache-Control:
   no-cache` (`protocol.md:253`); the app's 15 s ping / 45 s idle watchdog (`sse.ts:54`) tolerates normal
   proxy timeouts. Document `X-Accel-Buffering: no` (nginx) and `proxy_read_timeout ≥ 60s` for users.
7. **Credentials in the URL are rejected** — `pairing.ts:89`. Proxy Basic-auth must be at the tunnel layer,
   not in the host field.
8. Cosmetic/misleading copy: `index.tsx:313-316`, `settings.tsx:280,284`, `errors.ts:43`, `pairing.ts:108`,
   `index.tsx:123,262` all assume Tailscale or cleartext-LAN. `displayBaseUrl` (`pairing.ts:175-178`) hides
   the scheme, so settings cannot show whether the link is secure — append a lock/"https" hint or keep the
   scheme for non-http hosts.

### 9.3 Suggested minimal patch for B (if approved)
`pairing.ts` (private-host helper, copy, optional base path + `alt2`) → `index.tsx` (copy + insecure-public
confirmation) → `settings.tsx` (show scheme + connection type) → `errors.ts` (network message) →
`store.ts` (candidate list, short probe) → `docs/protocol.md` §1.2/§1.4 + `docs/remote-access.md`
(document Cloudflare tunnel, token-in-URL caveat, proxy buffering). Host-side QR emission stays a plugin task.

---

## 10. Test & verification plan

Unit (`npm --prefix app test`, node --test against `src/lib`):
- `pairing.test.mjs`: `alt2`/`alts` parsing and de-dup; `https://` + implicit port + IDN-ish host;
  rejection of `https://host/path` (or acceptance if §9.2-4 changes); `isPrivateHost` table
  (10.x, 172.16-31, 192.168, 127, 100.64/10, `::1`, public domain).
- **new** `questions.test.mjs`: tolerance rules (§7.4) — string options, `multiple` alias, single-question
  shorthand, missing ids; `toAnswerPayload` round-trip; `allAnswered` with/without custom text.
- `state-updates.test.mjs`: `mergeQuestion`/`removeQuestion` immutability + dedupe by id.
- `reliability.test.mjs` harness (`:14-45` `FakeClient.emit`) already lets us drive `question.request` →
  `pendingQuestions`, then `question-gone` → card removed.
- `transcript.test.ts`: `question/asked` + `question/decided` merge; `ask_user_question` tool card suppressed.

Static: `npm --prefix app run typecheck`, `npm --prefix app run lint` (AGENTS.md requires both before done).

Manual (emulator): use `tools/verify/mock-server.mjs` (add `question.request` + `/v1/questions`), then
verify on a real host with a Cloudflare tunnel: pair by typing `https://<name>.trycloudflare.com`, confirm
`GET /v1/health` and SSE both work, kill the tunnel mid-stream and confirm fallback/reconnect, and confirm
the question card survives scroll + keyboard.

APK: rebuild and check `tools/verify/verify-apk.mjs` still reports
`assets/index.android.bundle` (`:187-190`) — the JS-only change must not alter bundle naming.

---

## 11. Sequencing

1. Protocol text first (`docs/protocol.md` §3.10a, §4 table, §5 event table) — the repo's rule is
   "任何变更先改本文件" (`protocol.md:3`).
2. App plumbing: `questions.ts` + tests → `client.ts` → `store.ts` → `transcript.ts` (pure, testable first).
3. UI: `question-sheet.tsx` → `session/[id].tsx` slot → `message-list.tsx` history row.
4. Host counterpart (separate change set, `plugin/`): bridge hook for `ask_user_question`, `service.mjs`
   endpoints, `server.mjs` routes, `problemQuestions: true`, SSE broadcasts.
5. Ship the capability flag only when both ends are ready; app must tolerate hosts without it.

## 12. Out of scope
- Push notifications for pending questions.
- Persisting answers locally.
- Multi-account / multiple simultaneous hosts.
- iOS-specific ATS configuration (this repo builds Android only).
