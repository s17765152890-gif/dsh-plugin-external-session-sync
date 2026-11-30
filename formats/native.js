/**
 * Native writers: render a DSH conversation back into the exact JSONL shape its
 * own tool writes.
 *
 * The renderers in adapters.js answer "what is the smallest line that tool can
 * still read?". That is enough for a round trip through our own parser, but it
 * is NOT enough for the tool itself: Claude Code reopens a session expecting
 * `parentUuid` chains, `cwd`, a model-bearing assistant message and
 * `tool_use`/`tool_result` blocks; Codex expects a `session_meta` header,
 * monotonically increasing `ordinal` values and `function_call` /
 * `function_call_output` response items. A flattened text-only line makes the
 * tool show a broken or empty transcript.
 *
 * Input is a list of EXCHANGES as produced by `readDshSessionExchanges()`:
 *
 *   { seq, time, role: 'user' | 'assistant', text, calls: [{id,name,arguments}] }
 *   { seq, time, role: 'tool', callId, text, content, isError }
 *
 * An assistant exchange carries the calls it made in `calls`; the matching
 * `role: 'tool'` exchange carries their output. Keeping them as separate
 * exchanges lets each writer place them the way its own tool does.
 *
 * Every emitted line still carries `dshSyncId` (and `dshTitle`), which is what
 * keeps our own reader from importing our own output as a duplicate.
 */

import { randomUUID } from 'node:crypto'
import { adapterFor } from './adapters.js'

function isoTime(value, fallback) {
  const ms = Number(value)
  return new Date(Number.isFinite(ms) && ms > 0 ? ms : fallback).toISOString()
}

/**
 * A canonical 36-character UUID for a new line.
 *
 * Claude Code's session list filters filenames with a strict UUID regex and
 * reads the id back OUT of the filename, so a made-up id like
 * `${sessionId}-dsh-1` is not enough: the file would never be offered in
 * `--resume`, which is exactly the "the tool cannot see what we wrote" problem.
 */
export function canonicalUuid() {
  return randomUUID()
}

/** True when `value` is already a canonical UUID and can be used as-is. */
export function isCanonicalUuid(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

function textOfBlocks(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(block => (typeof block === 'string' ? block : typeof block?.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n')
}

function outputText(exchange) {
  if (typeof exchange.text === 'string' && exchange.text) return exchange.text
  return textOfBlocks(exchange.content)
}

function parseArguments(value) {
  if (typeof value !== 'string') return value ?? {}
  try { return JSON.parse(value) } catch { return { raw: value } }
}

/** Arguments back to the STRING the tool stores (Kimi keeps JSON text). */
function stringifyArguments(value) {
  return typeof value === 'string' ? value : JSON.stringify(value ?? {})
}

// ------------------------------------------------------------------ Claude Code

/**
 * Claude Code lines. `parentUuid` chains each line to the previous one; the
 * first line of a session has `parentUuid: null`. Tool calls live inside the
 * assistant message as `tool_use` blocks, and their results come back as a
 * `type:'user'` line whose content holds `tool_result` blocks - exactly how the
 * CLI itself records them.
 */
function renderClaudeSession(exchanges, options) {
  const { sessionId, title, cwd, version } = options
  const lines = []
  let parentUuid = null
  let counter = 0
  // Claude Code resolves a session id from the FILENAME and filters stems that
  // are not canonical UUIDs, so every uuid written here must be a real UUID.
  const nextUuid = () => {
    counter += 1
    return canonicalUuid()
  }
  const base = {
    isSidechain: false,
    userType: 'external',
    entrypoint: 'dsh-conversation-sync',
    ...(cwd ? { cwd } : {}),
    sessionId,
    ...(version ? { version } : {}),
  }
  for (const exchange of exchanges) {
    const timestamp = isoTime(exchange.time, options.now)
    if (exchange.role !== 'tool') {
      const uuid = nextUuid()
      const content = []
      if (exchange.text) content.push({ type: 'text', text: exchange.text })
      for (const call of exchange.calls ?? []) {
        content.push({ type: 'tool_use', id: call.id, name: call.name, input: parseArguments(call.arguments) })
      }
      if (!content.length) continue
      const calls = exchange.calls ?? []
      lines.push(JSON.stringify({
        parentUuid,
        ...base,
        type: exchange.role,
        message: {
          id: uuid,
          role: exchange.role,
          content,
          ...(exchange.role === 'assistant'
            ? { type: 'message', model: 'dsh', stop_reason: calls.length ? 'tool_use' : 'end_turn', stop_sequence: null }
            : {}),
        },
        uuid,
        timestamp,
        // `promptId` groups the lines of one user turn; the CLI writes it on
        // user lines and the resume UI groups by it.
        ...(exchange.role === 'user' ? { promptId: uuid } : {}),
        dshSyncId: `${sessionId}:${exchange.seq ?? counter}`,
        ...(title ? { dshTitle: title } : {}),
      }))
      parentUuid = uuid
      continue
    }
    if (!exchange.callId) continue
    const uuid = nextUuid()
    lines.push(JSON.stringify({
      parentUuid,
      ...base,
      type: 'user',
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: exchange.callId,
          content: outputText(exchange),
          ...(exchange.isError ? { is_error: true } : {}),
        }],
      },
      uuid,
      timestamp,
      dshSyncId: `${sessionId}:${exchange.seq ?? counter}`,
      ...(title ? { dshTitle: title } : {}),
    }))
    parentUuid = uuid
  }
  return lines
}

// -------------------------------------------------------------------- Codex CLI

const CODEX_VERSION = '0.0.0-dsh-conversation-sync'

/**
 * The provider name to record in a rollout header.
 *
 * Codex's session picker only offers a thread whose `session_meta` names a
 * provider its default listing covers: measured against codex 0.142.5, a header
 * with `model_provider: 'dsh-conversation-sync'` lists as ZERO sessions, while
 * the same rollout with `openai` appears immediately - even without a row in
 * `state_5.sqlite`, because `thread/list` back-fills missing rows from the
 * rollout file itself. `source` is filtered the same way: only `cli` is
 * accepted, never a made-up name.
 *
 * A declared-but-inactive provider is not enough either: with
 * `model_provider = "custom"` in the user's config, a rollout naming `custom`
 * stays hidden from the default listing (and appears only when the caller asks
 * for `modelProviders: ["custom"]` explicitly). `openai` is the one name every
 * install lists, so that is what a written header carries. It records where the
 * rollout was produced, not where the user's tokens go; switchers such as CC
 * Switch or ai-provider-switcher rewrite exactly this field, so their edit
 * changes nothing else in the file.
 *
 * Provenance is kept in `originator` and `cli_version`, which the picker
 * ignores.
 */
export function codexProviderFromConfig() {
  // Kept as a function (and exported) so callers and tests express the decision
  // in one place; the value is deliberately not configurable.
  return 'openai'
}

/**
 * Codex rollout lines. A rollout opens with `session_meta`, then every logical
 * item is a `response_item` with an increasing `ordinal`. Tool calls are
 * `function_call` items and their results `function_call_output`, joined by
 * `call_id` - the same join Codex itself uses.
 */
function renderCodexSession(exchanges, options, withHeader) {
  const { sessionId, title, cwd } = options
  // Always the provider every Codex install lists. See codexProviderFromConfig.
  const provider = 'openai'
  const lines = []
  // Ordinals must keep ascending when a later export appends to a rollout that
  // already has items, so the caller passes the highest one already on disk.
  let ordinal = Number(options.ordinalOffset) || 0
  if (withHeader) {
    // The very first ordinal of a rollout is 0, on the session_meta line.
    const stamp = isoTime(exchanges[0]?.time, options.now)
    lines.push(JSON.stringify({
      timestamp: stamp,
      ordinal,
      type: 'session_meta',
      payload: {
        session_id: sessionId,
        id: sessionId,
        timestamp: stamp,
        ...(cwd ? { cwd } : {}),
        // Provenance lives here: `originator` and `cli_version` are free text
        // the picker does not filter on, so they can name us.
        originator: 'dsh-conversation-sync',
        cli_version: CODEX_VERSION,
        // `source` IS filtered - only 'cli' (or Codex's own origin shapes) is
        // offered. A made-up value hides the rollout completely.
        source: 'cli',
        // The picker filters on this. CC Switch-style tools rewrite exactly this
        // field when the user changes provider, so anything we put here is a
        // default they replace - never a claim about where the tokens go.
        model_provider: provider,
        thread_source: 'user',
      },
      dshSyncId: `${sessionId}:meta`,
      ...(title ? { dshTitle: title } : {}),
    }))
    // No increment here: the header took the current ordinal, and every item
    // below pre-increments, so the first item lands on header + 1 (Codex starts
    // a rollout at 0 on session_meta and 1 on the first item).
  }
  // Codex decides whether a thread has any user text from its EVENTS, not from
  // `response_item` messages: a rollout whose user turns exist only as
  // response items lists with an empty preview (and can be filtered out
  // entirely). So every user turn is written twice - once as the response item
  // it belongs to, once as an `event_msg` the picker reads.
  const userEvents = (exchange, ref) => {
    if (exchange.role !== 'user' || !exchange.text) return []
    const common = {
      timestamp: isoTime(exchange.time, options.now),
      dshSyncId: ref,
      ...(title ? { dshTitle: title } : {}),
    }
    return [{
      ...common,
      type: 'event_msg',
      payload: {
        type: 'user_message',
        message: exchange.text,
        images: [],
      },
    }, {
      ...common,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: sessionId,
        turn_id: `turn-dsh-${exchange.seq ?? ordinal}`,
        item: {
          type: 'UserMessage',
          id: `item-dsh-${exchange.seq ?? ordinal}`,
          client_id: canonicalUuid(),
          content: [{ type: 'text', text: exchange.text, text_elements: [] }],
        },
      },
    }]
  }
  for (const exchange of exchanges) {
    const common = {
      timestamp: isoTime(exchange.time, options.now),
      dshSyncId: `${sessionId}:${exchange.seq ?? ordinal}`,
      ...(title ? { dshTitle: title } : {}),
    }
    if (exchange.role !== 'tool') {
      if (exchange.text) {
        ordinal += 1
        lines.push(JSON.stringify({
          ...common,
          ordinal,
          type: 'response_item',
          payload: {
            type: 'message',
            id: `msg-dsh-${ordinal}`,
            role: exchange.role,
            content: [{ type: exchange.role === 'user' ? 'input_text' : 'output_text', text: exchange.text }],
          },
        }))
        for (const event of userEvents(exchange, common.dshSyncId)) {
          ordinal += 1
          lines.push(JSON.stringify({ ...event, ordinal }))
        }
      }
      for (const call of exchange.calls ?? []) {
        ordinal += 1
        lines.push(JSON.stringify({
          ...common,
          ordinal,
          type: 'response_item',
          payload: {
            type: 'function_call',
            id: `fc-dsh-${ordinal}`,
            call_id: call.id,
            name: call.name,
            arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
          },
        }))
      }
      continue
    }
    if (!exchange.callId) continue
    ordinal += 1
    lines.push(JSON.stringify({
      ...common,
      ordinal,
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        id: `fco-dsh-${ordinal}`,
        call_id: exchange.callId,
        output: outputText(exchange),
      },
    }))
  }
  return lines
}

// ------------------------------------------------------- WorkBuddy / CodeBuddy

/**
 * WorkBuddy rows are one flat object per line: `message` carries the text,
 * `function_call`/`function_call_result` carry the tools joined by `callId`,
 * and `reasoning` carries the model's thinking. `timestamp` is milliseconds.
 */
function renderWorkbuddySession(exchanges, options) {
  const { sessionId, title } = options
  const lines = []
  let counter = 0
  let seq = 0
  const push = obj => {
    counter += 1
    lines.push(JSON.stringify({
      ...obj,
      dshSyncId: `${sessionId}:${seq || counter}`,
      ...(title ? { dshTitle: title } : {}),
    }))
  }
  for (const exchange of exchanges) {
    const timestamp = Number(exchange.time) || options.now
    seq = exchange.seq ?? 0
    if (exchange.role !== 'tool') {
      if (exchange.text) {
        push({
          type: 'message',
          id: `msg-dsh-${counter + 1}`,
          role: exchange.role,
          content: [{ type: exchange.role === 'user' ? 'input_text' : 'output_text', text: exchange.text }],
          timestamp,
        })
      }
      for (const call of exchange.calls ?? []) {
        push({
          type: 'function_call',
          callId: call.id,
          name: call.name,
          arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
          timestamp,
        })
      }
      continue
    }
    if (!exchange.callId) continue
    push({
      type: 'function_call_result',
      callId: exchange.callId,
      status: exchange.isError ? 'error' : 'success',
      output: outputText(exchange),
      timestamp,
    })
  }
  return lines
}

// ------------------------------------------------------------- Antigravity

/**
 * Antigravity transcripts are step logs: `source`/`type` decide the role, user
 * text is wrapped in `<USER_REQUEST>`, and tool calls hang off the model step as
 * `tool_calls`. `step_index` must increase monotonically.
 */
function renderAntigravitySession(exchanges, options) {
  const { sessionId, title } = options
  const lines = []
  let step = 0
  for (const exchange of exchanges) {
    step += 1
    const created = isoTime(exchange.time, options.now)
    const common = {
      step_index: step,
      status: 'DONE',
      created_at: created,
      tokens: null,
      dshSyncId: `${sessionId}:${exchange.seq ?? step}`,
      ...(title ? { dshTitle: title } : {}),
    }
    if (exchange.role !== 'tool') {
      if (!exchange.text && !(exchange.calls?.length)) continue
      lines.push(JSON.stringify({
        ...common,
        source: exchange.role === 'assistant' ? 'MODEL' : 'USER_EXPLICIT',
        type: exchange.role === 'assistant' ? 'PLANNER_RESPONSE' : 'USER_INPUT',
        content: exchange.role === 'assistant' ? exchange.text : `<USER_REQUEST>\n${exchange.text}\n</USER_REQUEST>`,
        ...(exchange.calls?.length
          ? { tool_calls: exchange.calls.map(call => ({ name: call.name, args: parseArguments(call.arguments) })) }
          : {}),
      }))
      continue
    }
    if (!exchange.callId) continue
    lines.push(JSON.stringify({
      ...common,
      source: 'SYSTEM',
      type: 'TOOL_RESULT',
      content: outputText(exchange),
      call_id: exchange.callId,
      ...(exchange.isError ? { is_error: true } : {}),
    }))
  }
  return lines
}

// -------------------------------------------------------------- Gemini CLI

/**
 * Gemini CLI records a session as a PATCH LOG: a metadata line, then
 * `{"$set": {"messages": [...]}}` lines that REPLACE the whole message list.
 * It rewrites the growing list on every turn, which is why a 24-line file can
 * hold one conversation twelve times over.
 *
 * We therefore write ONE patch carrying the complete list — the loader applies
 * it exactly as it applies the incremental ones, and the file stays linear
 * instead of quadratic. `previous` is the text already in the file: its last
 * `$set` is the base, so an append never loses earlier turns.
 */
function renderGeminiSession(exchanges, options) {
  const { sessionId, title, previous } = options
  const messages = []
  if (typeof previous === 'string' && previous) {
    for (const line of previous.split('\n')) {
      if (!line.includes('"$set"')) continue
      try {
        const parsed = JSON.parse(line)
        const list = parsed?.$set?.messages
        if (Array.isArray(list)) messages.splice(0, messages.length, ...list)
      } catch { /* a half-written last line is not a base */ }
    }
  }
  const stamp = ms => new Date(Number(ms) || options.now).toISOString()
  const byCall = new Map()
  for (const exchange of exchanges) {
    if (exchange.role === 'tool') {
      // Gemini hangs the result off the call it belongs to; a result without a
      // known call is dropped rather than turned into a fake user message.
      const call = byCall.get(exchange.callId)
      if (!call) continue
      call.result = [{ text: outputText(exchange) }]
      call.status = exchange.isError ? 'error' : 'success'
      continue
    }
    if (exchange.role === 'assistant') {
      const toolCalls = (exchange.calls ?? []).map(call => {
        const entry = { id: call.id, name: call.name, args: parseArguments(call.arguments), status: 'pending' }
        byCall.set(call.id, entry)
        return entry
      })
      if (!exchange.text && !toolCalls.length) continue
      messages.push({
        id: `dsh-${exchange.seq ?? messages.length}`,
        timestamp: stamp(exchange.time),
        type: 'gemini',
        content: exchange.text ? [{ text: exchange.text }] : [],
        thoughts: [],
        ...(toolCalls.length ? { toolCalls } : {}),
        model: 'dsh',
      })
      continue
    }
    if (!exchange.text) continue
    messages.push({
      id: `dsh-${exchange.seq ?? messages.length}`,
      timestamp: stamp(exchange.time),
      type: 'user',
      content: [{ text: exchange.text }],
    })
  }
  const lines = []
  if (options.withHeader !== false) {
    lines.push(JSON.stringify({
      sessionId,
      // Gemini keys a chat by the SHA-256 of its project root (verified against
      // real files: helios -> b79d1ba4014d12ac...). A made-up value makes the
      // CLI treat the file as belonging to another project.
      projectHash: options.projectHash || 'dsh-conversation-sync',
      startTime: stamp(exchanges[0]?.time),
      lastUpdated: stamp(options.now),
      kind: 'main',
      dshSyncId: `${sessionId}:meta`,
      ...(title ? { dshTitle: title } : {}),
    }))
  }
  lines.push(JSON.stringify({
    $set: { messages, lastUpdated: stamp(options.now) },
    dshSyncId: `${sessionId}:set-${messages.length}`,
    ...(title ? { dshTitle: title } : {}),
  }))
  return lines
}

// -------------------------------------------------------------- Kimi Code

/**
 * Kimi's `wire.jsonl` is a protocol log: one `metadata` header, then one
 * `context.append_message` per turn with `message.role` of user/assistant/tool.
 * Tool calls ride on the assistant message as `toolCalls[].function.{name,
 * arguments}` and the result is its own message carrying `toolCallId`.
 */
function renderKimiSession(exchanges, options) {
  const { sessionId, title } = options
  const lines = []
  if (options.withHeader !== false) {
    lines.push(JSON.stringify({
      type: 'metadata',
      protocol_version: 1,
      created_at: isoTime(exchanges[0]?.time, options.now),
      session_id: sessionId,
      dshSyncId: `${sessionId}:meta`,
      ...(title ? { dshTitle: title } : {}),
    }))
  }
  for (const exchange of exchanges) {
    const common = {
      type: 'context.append_message',
      timestamp: isoTime(exchange.time, options.now),
      dshSyncId: `${sessionId}:${exchange.seq ?? lines.length}`,
      ...(title ? { dshTitle: title } : {}),
    }
    if (exchange.role === 'tool') {
      if (!exchange.callId) continue
      lines.push(JSON.stringify({
        ...common,
        message: {
          role: 'tool',
          toolCallId: exchange.callId,
          content: [{ type: 'text', text: outputText(exchange) }],
        },
      }))
      continue
    }
    const content = []
    if (exchange.text) content.push({ type: 'text', text: exchange.text })
    const toolCalls = (exchange.calls ?? []).map(call => ({
      type: 'function',
      id: call.id,
      function: { name: call.name, arguments: stringifyArguments(call.arguments) },
    }))
    if (!content.length && !toolCalls.length) continue
    lines.push(JSON.stringify({
      ...common,
      message: {
        role: exchange.role === 'assistant' ? 'assistant' : 'user',
        content,
        ...(toolCalls.length ? { toolCalls } : {}),
      },
    }))
  }
  return lines
}

// ---------------------------------------------------------------- dispatcher

export function renderSessionLines(kind, exchanges, options = {}) {
  const opts = { now: Date.now(), sessionId: options.sessionId ?? 'dsh-session', ...options }
  if (!exchanges?.length) return ''
  const join = lines => lines.map(line => `${line}\n`).join('')
  if (kind === 'claude') return join(renderClaudeSession(exchanges, opts))
  if (kind === 'codex' || kind === 'trae') return join(renderCodexSession(exchanges, opts, options.withHeader !== false))
  if (kind === 'workbuddy') return join(renderWorkbuddySession(exchanges, opts))
  if (kind === 'antigravity') return join(renderAntigravitySession(exchanges, opts))
  if (kind === 'gemini') return join(renderGeminiSession(exchanges, opts))
  if (kind === 'kimi') return join(renderKimiSession(exchanges, opts))
  // Other stores keep using their adapter's renderer.
  const adapter = adapterFor(kind)
  return exchanges
    .map(exchange => adapter.render(
      { role: exchange.role, text: exchange.text, ts: exchange.time, meta: { calls: exchange.calls, callId: exchange.callId } },
      `${opts.sessionId}:${exchange.seq ?? 0}`,
      opts.title,
    ))
    .join('')
}

/**
 * Highest `ordinal` already present in a rollout file.
 *
 * Codex numbers every item and a later append must continue above the existing
 * maximum, otherwise the tool sees two items with the same ordinal and drops or
 * reorders history. Returns 0 for a file that has no ordinals.
 */
export function maxOrdinal(text) {
  if (typeof text !== 'string' || !text.includes('"ordinal"')) return 0
  let max = 0
  for (const line of text.split('\n')) {
    if (!line.includes('"ordinal"')) continue
    try {
      const value = Number(JSON.parse(line)?.ordinal)
      if (Number.isFinite(value) && value > max) max = value
    } catch {
      // A partially written trailing line is not a reason to fail an export.
    }
  }
  return max
}
