# V1 to V2 migration audit

Generated against `@opencode/plugin` 2.0.4 and the tree at commit `ae69576`; fork-identity lines were re-checked against `main` (`b1ca78f`). This maps every legacy V1 import and symbol to its V2 replacement, lists the exact delete set, and orders the migration slices. It is a working reference for the V2 epic and is removed once the legacy surface is gone.

## 0. State and V2 load path

- Read-only audit: no product, config, or lockfile edits.
- V2 host (`@opencode/plugin/dist/host.js:4-30`, `host.d.ts`): `Host.resolve` tries package subpaths `server` (fallback root `index.js`), `tui`, `rpc`; `Host.load(entrypoint)` imports the module and uses the default export. V2 calls default `{ id, setup }`; V1 calls default `{ id, setup, server }` and executes `server`.
- V2 `Plugin` (`dist/promise/plugin.d.ts:25-58`): `{ readonly id: string; readonly setup(context: Context): Cleanup | void }`, helper `define(plugin)`. V1 `Plugin` was `(ctx: PluginInput) => Promise<Hooks>`.
- V1 server export subpath: `package.json` still maps `./server` to `./dist/index.js` and `server.js` re-exports the same default, but that default is now a V2 `{ id, setup }` definition with no `.server` hook. V1 subpath consumers break by design and the subpath is removed with the rest of the V1 surface in S4. The legacy `createServer` compatibility factory is not handed a V2 command host, so its `/dcp-compress --oob` path fails closed with `Out-of-band compression is not available` instead of silently dropping the run.
- V2 Context domains present in 2.0.4: app, location, options, agent, aisdk, command, event, experimental.terminal, integration, mcp, model, generate, permission, plugin, provider, reference, rpc, session, shell, skill, storage, tool, vcs, websearch, worktree. Required domains session/tool/rpc/command/agent/location/app/permission all exist. There is NO `config` domain and no generic `Hooks` bag; a server Context has no `tui` (TUI has its own Context).
- Exact signatures used to judge lib/v2/index.ts:
    - session: `SessionDomain = Pick<SessionApi, create|get|switchAgent|switchModel|prompt|generate|command|synthetic|interrupt|update|move|wait|context> & { hook: ModelHooks<SessionHooks> }`; `SessionHooks` keys (session.d.ts:106-117): prompt, context, compaction, generate, title, model.request, http.request, http.response, experimental.ws.handshake, retry. No `experimental.ws.receive` in 2.0.4 types.
    - SessionContext 29-35: `{ sessionID, model, system: SystemPart[], messages: Message[], options, agent, tools }`; compaction adds `result?`. `SessionHttpResponse` 72-79: `{ sessionID, agent, model, kind, request, response }`.
    - client session.prompt input is flattened `{ sessionID, text, delivery? }`; synthetic `{ sessionID, text, description?, metadata?, delivery?, resume? }`; session.get returns `SessionInfo` directly; session.context returns `SessionMessageInfo[]`; command input `{ sessionID, name, text, ... }`.
    - tool: `ToolContext` (tool.d.ts:9-11) `{ sessionID, agent, messageID, id, progress }`; execute returns `Promise<Tool.Result<Output>>`. `@opencode/schema/tool`: `Context` same; `Options { namespace?, permission?, codemode?, pinned? }`; `ValueSchema = Schema.Codec | StandardSchemaV1 | JsonSchema`; `Result { output?, content?: string | ReadonlyArray<TextContent | FileContent>, metadata? }`; `Info { name, input, description, execute, output?, options? }`.
    - command: `CommandInvocation { sessionID, prompt: PromptInput.Prompt, delivery }`; `CommandDefinition { name, description?, execute }`; `CommandDomain = Pick<CommandApi,"list"> & { transform, reload }`.
    - agent: `AgentDomain extends AgentApi & { transform, list, get, default, update, remove, reload }`; `agent.get` returns `AgentGetOutput = { location, data: AgentInfo }`.
    - permission: `PermissionDomain = Pick<PermissionApi,"list"|"get"|"reply"> & { hook("evaluate") }`; `PermissionEvaluation { sessionID, agent?, action, resources, metadata?, source?, effect, message? }`. No `assert` in 2.0.4 types.
    - rpc: `RpcDomain.register(definition, handlers)`; `@opencode/schema/rpc` `PortableMethod.input/output = StandardSchemaV1<unknown,unknown> | JsonSchema`; zod-4 schemas satisfy StandardSchema.
    - app: `{ name, version, channel }`. Server `ctx.location: Location.Info { directory, workspaceID?, project{id,directory,canonical} }`; TUI `ctx.location?: LocationRef`.
    - TUI (`tui/context.d.ts:442-458`): `Context { options, location?, app, renderer, client: OpenCodeClient, data, attention, theme: ResolvedTheme, themeMode, markdown, keymap, storage, ui }`; `ui.dialog{show,set,clear,alert,confirm,prompt,select}`, `ui.toast`, `ui.format`, `ui.router`, `ui.panel`, `ui.tabs`, `ui.slot`; `keymap.layer/dispatch/commands/mode`; `data.session/route/location`; `SlotMap` includes "app". TUI plugin is `Definition { id, setup }`.
    - @opencode/ai/schema/messages: native `Message` uses `content: ContentPart[]` (text/media/tool-call/tool-result), not V1 `parts`; `SystemPart = { type:"text", text, cache?, metadata? }`; `ToolResultPart.result` is tagged `{ type:'text'|'json'|'error'|'content', value }`.
- Version nuance confirmed from lib/v2/index.ts comments: `permission.assert` "exists from OpenCode 2.0.29", `experimental.ws.receive` "exists from OpenCode 2.0.6"; both are absent from the installed 2.0.4 type package, which is why the runtime casts. Migration must either raise @opencode/plugin to a type version that declares them or feature-detect and gate.

## 1. Exact V1-only imports/symbols → V2 replacement

Format: `file:line — V1 item — replacement`.
ENTRY

- index.ts:1 — `import type { Plugin } from "@opencode-ai/plugin"` — use `@opencode/plugin` `Plugin` namespace; export `{ id, setup }` (or `Plugin.define`).
- index.ts:12-18 — V1 hook-factory imports (`createChatMessageTransformHandler`, `createCommandExecuteHandler`, `createEventHandler`, `createSystemPromptHandler`, `createTextCompleteHandler`) — split shared handlers into `lib/runtime/*`; delete the three V1-only ones.
- index.ts:21-22 — V2 `setup` + V1 `createV1CommandHost` import — keep `setup`; delete `createV1CommandHost`.
- index.ts:24-138 — `const server: Plugin = async (ctx) => ...` V1 factory with hooks at 59-64 (`experimental.chat.system.transform`), 65-72 (`experimental.chat.messages.transform`), 73 (`experimental.text.complete`), 74-82 (`command.execute.before`), 83 (`event`), 84-91 (`tool.compress`), 92-136 (`config`) — delete; V2 equivalents are `ctx.session.hook("context"|"compaction")`, `ctx.command.transform`, `ctx.session` event hooks, `ctx.tool.transform`, `ctx.permission.hook("evaluate")`/`ctx.options`; no config hook.
- index.ts:140 — dual `{ id:"opencode-dcp", setup, server }` — V2-only `{ id:"opencode-dcp", setup }`.
- index.ts:25 — `getConfig(ctx)` — keep/migrate to structural V2 context (see lib/config.ts).
- index.ts:39-41 — `configureClientAuth(ctx.client)` (lib/auth.ts, SDK `_client`/interceptors) — delete for plugin path (auth belongs to CLI if still needed).
- index.ts:48 — `startAutoUpdate(ctx, ...)` — migrate to V2 setup or drop; currently unreachable under V2.
- server.js:1 — `export { default } from "./dist/index.js"` — delete; V2 host falls back to package root.

SHARED HOOKS

- lib/hooks.ts:66-113 — `createSystemPromptHandler` — KEEP, move to `lib/runtime/system-prompt.ts`; already invoked by V2 at lib/v2/index.ts:337-348.
- lib/hooks.ts:115-173 — `createChatMessageTransformHandler` — DELETE; V2 context/compaction event already projects messages (lib/v2/index.ts:251-356).
- lib/hooks.ts:175-194 — `CommandHost` interface (`sendMessage`, `modelLimit`, `notifyOverLimit`, `runOutOfBand`) — KEEP shared; `sendMessage` is the V2 seam.
- lib/hooks.ts:196-416 — `createCommandExecuteHandler` — KEEP, move to `lib/runtime/command-handler.ts`; already invoked by V2 at lib/v2/index.ts:573-620.
- lib/hooks.ts:418-425 — `createTextCompleteHandler` — DELETE; V2 has no finished-text hook; wire cleaning uses http.response (lib/v2/index.ts:236-240) and ws.receive (241-250, 2.0.6+).
- lib/hooks.ts:427-509 — `createEventHandler` (message.part.updated timing) — DELETE; V2 session/context hooks carry the data.

COMMAND-HOST BRIDGE

- lib/v2/command-host.ts:19-34 — `createV1CommandHost` (throws if no V2 host; used by index.ts:74-82) — DELETE; pass the host to `createCommandExecuteHandler` by closure from V2 setup.
- lib/v2/command-host.ts:6-13 / 15-17 — `registerV2CommandHost` / `getV2CommandHost` — DELETE the cross-interface registry once V1 is gone; V2 command.transform can close over the host. Used at lib/v2/index.ts:515 and 689.

TUI

- tui.tsx:3 — `import type { TuiPluginModule } from "@opencode-ai/plugin/tui"` — DELETE; use `@opencode/plugin/tui` `Plugin.Definition` (already imported at tui.tsx:7).
- tui.tsx:4-6 — `registerCommands`, `loadConfig`, `openPanelModal` from `lib/tui` — DELETE; V2 setup uses `ctx.keymap.layer`, `ctx.ui.dialog`, `ctx.data`/`ctx.client`.
- tui.tsx:10-23 — `tui: TuiPluginModule["tui"]` V1 function — DELETE.
- tui.tsx:25-29 — dual `satisfies TuiPluginModule & Plugin.Definition` — `export default { id, setup } satisfies Plugin.Definition`.
- lib/tui/types.ts:1 — `TuiPluginModule` import — DELETE; :4 `TuiApi` — DELETE; :27-34 `DcpCommand` — DELETE. Keep :5-18 `Theme`, :20-24 `ViewApi`, :25 `StatsReport`; retype them against `@opencode/plugin/tui` `Context`/`ResolvedTheme` (or move to `lib/tui/view-types.ts`).
- lib/tui/commands.ts:1-31 — V1 keymap registration (`keymap.registerLayer` namespace/name/title/desc/slashName, `api.command.register`) — DELETE; V2 `lib/v2/tui.tsx` already uses `ctx.keymap.layer`.
- lib/tui/data.ts:1-73 — `loadConfig`/`activeSessionID`/`sessionMessages`/`buildSessionState`/`loadSessionData` against `TuiApi` (`api.client`, `api.route`, `api.state.session.messages`, `api.state.part`) — DELETE; V2 uses `ctx.data.session`, `ctx.data.route`, `ctx.client.session.*`.
- lib/tui/modals.tsx — V1 modal wrappers using `TuiApi`/`loadSessionData`/`saveManualModeSetting` — DELETE; V2 `ctx.ui.dialog`.
- lib/tui/{dialogs,ui,format}.tsx/ts — shared renderers; keep; their only V1 coupling is `Theme`/`ViewApi` from `lib/tui/types.ts`.
- lib/v2/tui.tsx — V2 TUI already correct: `ctx.client.rpc`, `ctx.location ?? ctx.data.location.default()`, `ctx.renderer`, `ctx.theme`, `ctx.ui.dialog/router/slot({append:"app"})`, `ctx.keymap.layer`, `ctx.client.session.command`; keep.

V1-ONLY SUPPORT MODULES

- lib/ui/utils.ts:192 — `cacheSystemPromptTokens` — only lib/hooks.ts:142 + tests/token-usage.test.ts:628-665; DELETE or re-home to a V2 system-prompt hook; no V1 import remains after chat transform deletion.
- lib/messages/shape.ts:35 — `filterMessagesInPlace` — only lib/hooks.ts:125 (V1 chat transform); DELETE if not needed by V2 projection.
- lib/host-permissions.ts:1-101 — V1 host-permission snapshot (index.ts:8, lib/hooks.ts:37, lib/compress-permission.ts:2, tests/host-permissions.test.ts) — DELETE; V2 derives rules from agent/session permissions at lib/v2/index.ts:197-207.
- lib/compress-permission.ts:13-25 — `syncCompressPermissionState` — V1-only; DELETE. :6-11 `compressPermission` is shared (inject.ts:7, modals.tsx:5, help.ts:9, hooks.ts:38) — KEEP.
- lib/config.ts:5 — `import type { PluginInput } from "@opencode-ai/plugin"`; :7-15 `ConfigContext = Pick<PluginInput,"directory"> & { client.tui.showToast }` — MIGRATE to a structural type: `{ directory: string; client: { tui: { showToast(...) } } }` or V2 `ctx.location` + app/client.
- lib/update.ts:4 — `PluginInput` import; :19 `startAutoUpdate(ctx: PluginInput)` — MIGRATE to structural `{ directory, client }`; call from V2 setup (or feature-gate) because only index.ts:48 calls it today.
- lib/auth.ts `configureClientAuth` — V1-only at index.ts:40 (SDK `_client`/interceptors) — DELETE for plugin; keep only if CLI needs it.

TOOL/SCHEMA HELPERS (shared runtime, V1 API)

- lib/compress/message.ts:1 — `import { tool } from "@opencode-ai/plugin"`; :17-42 `buildSchema` uses `tool.schema`; :44-152 `createCompressMessageTool` returns `ReturnType<typeof tool>` and reads `(toolCtx as any).callID` at 54-57 — MIGRATE to neutral `{ name, description, input: ValueSchema, execute(input, ToolContext) => Promise<Tool.Result> }` using `@opencode/schema/tool` or zod; replace `callID` with `context.id`.
- lib/compress/range.ts:1 — same `tool` import; :30-57 schema; :59-226 `createCompressRangeTool` with legacy `messageID`/`callID` — same migration.
- lib/compress/oob.ts:13 — `import { tool, type ToolDefinition }`; :981-984 `OutOfBandToolDefinition`; :986+ `createOutOfBandTools` (overview/read/compress) with `tool.schema` and legacy execute — MIGRATE to the same neutral descriptor; no @opencode-ai/plugin import may remain.
- lib/v2/index.ts:2 — `import { tool, type ToolDefinition }`; :358 returns `ToolDefinition`; :444-514 `tool.transform`; :450 and :507-508 `tool.schema.object/string`; :458-489 legacy ToolContext shim `{ sessionID, messageID, callID, agent, directory, worktree, abort, ask, metadata }` cast — MIGRATE to `ValueSchema` and real V2 `ToolContext`; return `Tool.Result`; delete the fake shim (no abort/ask/directory/worktree in V2).
- lib/v2/rpc.ts:1 — `import { tool }`; :3 `const z = tool.schema`; :36-60 rpc definition — MIGRATE to `import { z } from "zod"` or `@opencode/schema`; `register` accepts StandardSchema/JsonSchema.

V2 RUNTIME ADAPTATIONS (not V1 imports but signature deltas)

- lib/v2/index.ts:217-227,466-485 — casts `ctx.permission` to add `assert` — replace with declared `permission.hook("evaluate")` and/or tool `options.permission`; if targeting runtime <2.0.29, feature-detect (no `assert`).
- lib/v2/index.ts:241-250 — casts `session.hook("experimental.ws.receive")` — keep only behind a declared type (runtime 2.0.6+) or feature-detect; 2.0.4 types lack it.
- lib/v2/index.ts:181 — `agent.get({agentID})` destructures `{data}` — correct for `AgentGetOutput {location,data}`; `session.get` at 109-110 returns `SessionInfo` directly — do not blanket-wrap.
- lib/v2/index.ts:145-169 — client shim `{ session.get/messages/prompt, tui.showToast }` adapting V1 SDK-style calls — keep as the structural boundary for shared handlers.

V1 SDK TYPE IMPORTS (all migrate to local structural DTOs / @opencode/ai projection)

- lib/state/types.ts:3 — `import { Message, Part } from "@opencode-ai/sdk/v2"`; `WithParts` 5-8 — define local `MessageDto`/`PartDto` (or derive from `@opencode/ai` + projection) and keep `WithParts` internal.
- lib/token-utils.ts:2 — `AssistantMessage, UserMessage` from `@opencode-ai/sdk/v2` — use local DTO/casts.
- lib/messages/inject/utils.ts:9 — `UserMessage` — local DTO.
- lib/messages/prune.ts:7 — `UserMessage` — local DTO.
- lib/messages/utils.ts:4 — `UserMessage` — local DTO.
- lib/commands/context.ts:39 — `AssistantMessage, TextPart, ToolPart` — local DTO/project from V2 content parts.

KEEP (V2/shared): lib/v2/messages.ts:1 `Message,ContentPart,ToolResultPart` from `@opencode/ai/schema/messages`; lib/v2/messages.ts:2, lib/v2/index.ts:1, lib/v2/tui.tsx:2, tui.tsx:7, tests/logger/index.ts:1, tests/logger/v2.ts:1 from `@opencode/plugin`; lib/tui/ui.tsx:3 `@opentui/core`; `@opentui/solid` jsx pragma at tui.tsx:1, lib/tui/\*.tsx, lib/v2/tui.tsx:1; no direct `@opencode/client` source import (only via V2 Context).

## 2. Exact delete list (files and symbols)

Files to delete entirely:

- server.js
- lib/host-permissions.ts
- lib/tui/commands.ts
- lib/tui/data.ts
- lib/tui/modals.tsx
- lib/v2/command-host.ts
- tests/logger/v1.ts
- tests/host-permissions.test.ts

Symbols/functions to delete from kept files:

- index.ts:24-138 V1 `server` factory and all V1 hook registrations; index.ts:1 `Plugin` import.
- lib/hooks.ts:115-173 `createChatMessageTransformHandler`, 418-425 `createTextCompleteHandler`, 427-509 `createEventHandler`; remove their imports (FilterMessagesInPlace, cacheSystemPromptTokens).
- lib/compress-permission.ts:13-25 `syncCompressPermissionState`.
- lib/ui/utils.ts:192 `cacheSystemPromptTokens` (if not re-homed); lib/messages/shape.ts:35 `filterMessagesInPlace` (if not used by V2).
- lib/auth.ts `configureClientAuth` (plugin path).
- tui.tsx:3 `TuiPluginModule` import, 10-23 `tui` function; dual export at 25-29.
- lib/tui/types.ts:1 `TuiPluginModule`, :4 `TuiApi`, :27-34 `DcpCommand`.
- package.json: `@opencode-ai/plugin` from peerDependencies 59-61, devDependencies 70-79, overrides 82; `./server` and `./tui` source exports 12-25 as applicable; `server.js`/`tui.tsx` from files 90-97; Tarquinen identity (name line 3, author line 57; repository/bugs/homepage 51-56 are already the mmabdpr fork).
- tests: V1 imports/cases in tests/hooks-permission.test.ts:5-9,184-211,272,282,475,566,646; tests/message-priority.test.ts:4,768; tests/oob.test.ts:22,795,829; tests/token-usage.test.ts:5,628-665; tests/logger/index.ts:1-10 dual fixture and tests/logger/package.json:23,27 peer.

## 3. Dependency-ordered slices (files + API change + tests)

S0 (prereq for S1) — Decouple shared runtime from V1 types/tool helpers. Files: lib/compress/{message,range,oob}.ts, lib/v2/{index,rpc}.ts, lib/state/types.ts, lib/token-utils.ts, lib/messages/{inject/utils,prune,utils}.ts, lib/commands/context.ts, lib/config.ts, lib/update.ts. Change: neutral tool descriptor + `Tool.Result`; local structural message DTOs (keep lib/v2/messages.ts projection); structural config/update context. Tests: update hooks-permission/message-priority/token-usage; add schema/tool unit tests. Gate: 100% line/branch/function/statement coverage on changed modules.
S1 — V2 entry. Files: index.ts, lib/v2/index.ts, package.json, tsup.config.ts, tests/v2-entry.test.ts. Change: default `{id, setup}` (Plugin.define or `satisfies Plugin.Plugin`); delete server factory/hooks/config; move or drop startAutoUpdate; package `exports["."] → dist/index.js`, remove server shim, declare `@opencode/plugin` peer; tsup entry index. Tests: fake V2 Context asserting setup returns cleanup.
S2 — V2 runtime port. Files: lib/hooks.ts, lib/v2/{index,command-host}.ts, lib/v2/rpc.ts, tests/{hooks-permission,oob,v2-runtime}.test.ts. Change: permission.assert → `permission.hook("evaluate")`/tool `options.permission` (or feature-detect); ws.receive → declared hook (2.0.6+) or gate; ToolContext `id`/`progress`, no abort/ask/directory/worktree, return Tool.Result; split shared handlers to lib/runtime; delete V1 handlers and command-host bridge. Tests: rewrite oob host tests; add V2 runtime tests.
S3 — V2 TUI. Files: tui.tsx, lib/tui/\*\*, lib/v2/tui.tsx, package.json, tsup.config.ts, tests/v2-tui-entry.test.ts. Change: `{id, setup} satisfies Plugin.Definition`; delete V1 TuiPluginModule/tui function/commands/data/modals; retype Theme/ViewApi/StatsReport on V2 Context; export `./tui` → compiled `dist/tui.js`; add tui tsup entry.
S4 — Delete V1 code, deps, build entries. Files: delete list above; package.json (remove @opencode-ai/plugin, possibly @opencode-ai/sdk), scripts/verify-package.mjs (16-24,26-35,68-82,84-90,180), tsconfig.json, tsup.config.ts, README. Also finish the fork identity: package `name` (line 3) and `author` (line 57) must be the mmabdpr fork; repository/bugs/homepage are already correct; coordinate with lib/plugin-identity.ts:21 and lib/update.ts:17.
S5 — Build/package modernization. Files: tsup.config.ts (entries index.ts + tui.tsx, dts), tsconfig.json (allowJs false for shipped code), package.json engines/files/peers, CI, scripts/verify-package.mjs cold-tarball check, docs. Verify no shipped .js/.mjs runtime remains except build output.

## 4. Risks / decisions

- @opencode/plugin 2.0.4 types have no `permission.assert` and no `experimental.ws.receive`; current casts rely on runtime 2.0.29+/2.0.6+. Confirm the target OpenCode runtime before porting; otherwise feature-gate these (permission ask and wire cleaning are the affected features).
- V2 ToolContext lacks abort/ask/directory/worktree; all compression executors depend on them. Refactor to injected context and Tool.Result; ask-permission cannot be raised inside execute without the permission domain hook.
- V2 context/compaction `messages` are native `@opencode/ai` `Message.content`, while internal `WithParts` uses `parts`; lib/v2/messages.ts is the required bridge — do not delete.
- V2 TUI `ctx.location` is optional; `ctx.data.location.default()` fallback is required.
- `tui.tsx` currently ships as TS source (`exports["./tui"].import = "./tui.tsx"`); the V2 build must point it at compiled `dist/tui.js`.
- Package is still `@tarquinen/opencode-dcp` by Tarquinen; the fork identity (`name` line 3, `author` line 57) must be corrected with the dependency cleanup.
- @opencode/plugin is only a devDependency today while @opencode-ai/plugin is the peer; V2 peer metadata must be corrected.
- Installed @opentui/core is 0.4.5 (not 0.5.x); @opentui/solid pragma is still required and supported.
- The 100% coverage obligation makes every touched module expensive; S0/S1/S2/S3 must keep tests green slice by slice.
