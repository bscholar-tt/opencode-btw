import type { Plugin, Hooks } from "@opencode-ai/plugin"
import type {
  Message,
  Part,
  TextPart,
  Session,
  TextPartInput,
} from "@opencode-ai/sdk"

// ─── Types ────────────────────────────────────────────────────────────────────

type MessageRow = { info: Message; parts: Part[] }

// ─── Constants ────────────────────────────────────────────────────────────────

// Title given to BTW sub-sessions — used by both plugins as a coordination signal
export const BTW_SESSION_TITLE = "[btw]"

// Prefix injected into the first user message of a BTW session so we can strip
// it when building the inject payload from session messages
const CONTEXT_PREFIX_MARKER = "[Main session context — for reference only]"
const SIDE_QUESTION_MARKER = "[Side question]"

export const BTW_SYSTEM_PROMPT = [
  "You are a BTW (by the way) parallel assistant.",
  "The user has a side question separate from their main working session.",
  "If main session context is provided above the question, use it for background understanding only.",
  "Do not continue or act on any incomplete main session work unless explicitly asked.",
  "Answer concisely and helpfully.",
].join(" ")

// ─── Helpers ──────────────────────────────────────────────────────────────────

function textOf(parts: Part[]): string {
  return parts
    .filter((p): p is TextPart => p.type === "text")
    .map((p) => p.text)
    .join("\n")
    .trim()
}

// Strip context prefix from btw user messages so we only surface the question
function extractQuestion(raw: string): string {
  const sideMarkerIdx = raw.indexOf(SIDE_QUESTION_MARKER)
  if (sideMarkerIdx !== -1) {
    return raw.slice(sideMarkerIdx + SIDE_QUESTION_MARKER.length).trim()
  }
  const contextMarkerIdx = raw.indexOf(CONTEXT_PREFIX_MARKER)
  if (contextMarkerIdx !== -1) {
    // Fall back to whatever comes before the context block
    return raw.slice(0, contextMarkerIdx).trim() || raw
  }
  return raw
}

// Set output.parts to an ignored entry so the main LLM never sees this message.
// `ignored: true` is filtered by toModelMessages() before the LLM call.
function ignore(output: { parts: Part[] }, label = "[btw]"): void {
  output.parts.splice(0)
  ;(output.parts as unknown as TextPartInput[]).push({ type: "text", text: label, ignored: true })
}

// ─── Plugin ───────────────────────────────────────────────────────────────────

export const server: Plugin = async ({ client }): Promise<Hooks> => {
  // Track which sessions are BTW sessions (for system prompt injection).
  // Populated via the event hook when a "[btw]" session is created.
  const btwSessions = new Set<string>()

  // ── Helpers ─────────────────────────────────────────────────────────────────

  async function findBtwSession(mainSessionId: string): Promise<Session | null> {
    const res = await client.session.list({})
    const sessions = res.data as unknown as Session[]
    return (
      sessions.find(
        (s) => s.parentID === mainSessionId && s.title === BTW_SESSION_TITLE,
      ) ?? null
    )
  }

  async function getBtwThread(
    btwSession: Session,
  ): Promise<Array<{ question: string; answer: string }>> {
    const res = await client.session.messages({ path: { id: btwSession.id } })
    const rows = res.data as unknown as MessageRow[]
    const exchanges: Array<{ question: string; answer: string }> = []

    for (let i = 0; i < rows.length - 1; i++) {
      const row = rows[i]
      const next = rows[i + 1]
      if (row?.info.role === "user" && next?.info.role === "assistant") {
        exchanges.push({
          question: extractQuestion(textOf(row.parts)),
          answer: textOf(next.parts),
        })
        i++ // skip the assistant row on next iteration
      }
    }
    return exchanges
  }

  function formatThread(thread: Array<{ question: string; answer: string }>): string {
    return thread
      .map((e, i) => `**Q${i + 1}:** ${e.question}\n**A:** ${e.answer}`)
      .join("\n\n---\n\n")
  }

  // ── Hooks ────────────────────────────────────────────────────────────────────

  const configHook: NonNullable<Hooks["config"]> = async (config) => {
    config.command ??= {}
    Object.assign(config.command, {
      btw: {
        template: "$ARGUMENTS",
        description:
          "Ask a side question in a BTW floating panel. Answered in a popup, not in the main session.",
      },
      "btw:new": {
        template: "$ARGUMENTS",
        description: "Clear the BTW thread and start fresh. Optional: provide a first question.",
      },
      "btw:tangent": {
        template: "$ARGUMENTS",
        description: "Ask a contextless BTW side question (no main session context passed).",
      },
      "btw:inject": {
        template: "$ARGUMENTS",
        description: "Inject the full BTW thread into the main session for the agent to use.",
      },
      "btw:summarize": {
        template: "$ARGUMENTS",
        description: "Summarize the BTW thread and inject the summary into the main session.",
      },
      "btw:clear": {
        template: " ",
        description: "Discard the current BTW thread and session.",
      },
    })
  }

  const commandExecuteBefore: NonNullable<Hooks["command.execute.before"]> = async (
    input,
    output,
  ) => {
    const { command: cmd, sessionID: mainSessionId, arguments: rawArgs } = input
    if (!cmd.startsWith("btw")) return

    const question = rawArgs.replace(/\B--save\b/, "").trim()

    // btw / btw:new / btw:tangent ─ handled visually by the TUI plugin
    // The main LLM must not see these at all.
    if (cmd === "btw" || cmd === "btw:new" || cmd === "btw:tangent") {
      ignore(output)
      return
    }

    // btw:clear ─ TUI plugin deletes the session; server just acknowledges silently
    if (cmd === "btw:clear") {
      ignore(output, "[btw:clear]")
      return
    }

    // btw:inject / btw:summarize ─ look up the BTW session and build inject payload
    if (cmd === "btw:inject" || cmd === "btw:summarize") {
      const btwSession = await findBtwSession(mainSessionId)
      if (!btwSession) {
        ignore(output, "[btw: no active thread]")
        return
      }

      const thread = await getBtwThread(btwSession)
      if (thread.length === 0) {
        ignore(output, "[btw: thread is empty]")
        return
      }

      if (cmd === "btw:inject") {
        const extra = question ? `\n\nAdditional instructions: ${question}` : ""
        output.parts.splice(0)
        ;(output.parts as unknown as TextPartInput[]).push({
          type: "text",
          text: `The following is from a parallel BTW side conversation. Please incorporate this context:\n\n${formatThread(thread)}${extra}`,
        })
      } else {
        // btw:summarize: ask the BTW session itself to summarize
        const rawThread = thread.map((e) => `Q: ${e.question}\nA: ${e.answer}`).join("\n\n")
        const summarizePrompt =
          `Summarize this conversation concisely. Preserve key decisions, plans, insights, and action items. Output only the summary:\n\n${rawThread}` +
          (question ? `\n\nAdditional instructions: ${question}` : "")

        try {
          const res = await client.session.prompt({
            path: { id: btwSession.id },
            body: { parts: [{ type: "text", text: summarizePrompt } as TextPartInput] },
          })
          const parts = (res.data as unknown as { parts?: Part[] }).parts ?? []
          const summary = parts
            .filter((p): p is TextPart => p.type === "text")
            .map((p) => p.text)
            .join("\n")
            .trim()

          output.parts.splice(0)
          ;(output.parts as unknown as TextPartInput[]).push({
            type: "text",
            text: `Summary from parallel BTW conversation:\n\n${summary}`,
          })
        } catch {
          ignore(output, "[btw:summarize failed]")
        }
      }
      return
    }
  }

  // Inject the BTW-focused system prompt for BTW sub-sessions.
  // The TUI plugin creates these with title BTW_SESSION_TITLE; the event hook
  // below populates btwSessions so we can detect them here.
  const chatSystemTransform: NonNullable<Hooks["experimental.chat.system.transform"]> = async (
    input,
    output,
  ) => {
    if (!input.sessionID || !btwSessions.has(input.sessionID)) return
    output.system.unshift(BTW_SYSTEM_PROMPT)
  }

  // Track new sessions so we can detect BTW sessions by title
  const eventHook: NonNullable<Hooks["event"]> = async ({ event }) => {
    if (event.type !== "session.updated" && event.type !== "session.created") return
    const session = (event as { properties?: { info?: Session } }).properties?.info
    if (session?.title === BTW_SESSION_TITLE) {
      btwSessions.add(session.id)
    }
  }

  return {
    config: configHook,
    "command.execute.before": commandExecuteBefore,
    "experimental.chat.system.transform": chatSystemTransform,
    event: eventHook,
  }
}
