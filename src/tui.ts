import type { TuiPlugin } from "@opencode-ai/plugin/tui"
import type { Session, TextPartInput, Part, TextPart, Message } from "@opencode-ai/sdk/v2"
import { BTW_SESSION_TITLE, BTW_SYSTEM_PROMPT } from "./index.js"

// ─── Types ────────────────────────────────────────────────────────────────────

type BtwEntry = { question: string; answer: string; timestamp: number }
type BtwState = { sessionId: string; thread: BtwEntry[] }

// ─── Constants ────────────────────────────────────────────────────────────────

const CONTEXT_PREFIX = "[Main session context — for reference only]"
const SIDE_QUESTION_MARKER = "[Side question]"
const MAX_CONTEXT_TURNS = 8

// ─── Helpers ──────────────────────────────────────────────────────────────────

function textOf(parts: Part[]): string {
  return parts
    .filter((p): p is TextPart => p.type === "text")
    .map((p) => p.text)
    .join("\n")
    .trim()
}

// ─── Plugin ───────────────────────────────────────────────────────────────────

export const tui: TuiPlugin = async (api) => {
  // main sessionId → btw state (in-memory, per TUI lifecycle)
  const btwByMain = new Map<string, BtwState>()

  // ── Helpers ─────────────────────────────────────────────────────────────────

  async function getOrCreateBtwSession(mainSessionId: string): Promise<BtwState> {
    const existing = btwByMain.get(mainSessionId)
    if (existing) return existing

    const res = await api.client.session.create({
      parentID: mainSessionId,
      title: BTW_SESSION_TITLE,
    })
    const session = res.data as Session

    const state: BtwState = { sessionId: session.id, thread: [] }
    btwByMain.set(mainSessionId, state)
    return state
  }

  async function clearBtwSession(mainSessionId: string): Promise<void> {
    const state = btwByMain.get(mainSessionId)
    if (!state) return
    try {
      await api.client.session.delete({ sessionID: state.sessionId })
    } catch {
      // Session may already be gone
    }
    btwByMain.delete(mainSessionId)
  }

  async function getMainContext(mainSessionId: string): Promise<string> {
    try {
      const res = await api.client.session.messages({ sessionID: mainSessionId })
      const rows = res.data ?? []

      if (rows.length === 0) return ""

      return rows
        .filter((r) => r.info.role === "user" || r.info.role === "assistant")
        .slice(-MAX_CONTEXT_TURNS)
        .map((r) => {
          const label = r.info.role === "user" ? "User" : "Assistant"
          const text = textOf(r.parts as Part[]).slice(0, 400)
          return `${label}: ${text}`
        })
        .join("\n")
    } catch {
      return ""
    }
  }

  async function runBtwQuery(
    btwSessionId: string,
    question: string,
    context: string,
  ): Promise<string> {
    const text = context
      ? `${CONTEXT_PREFIX}\n${context}\n\n${SIDE_QUESTION_MARKER}\n${question}`
      : question

    const res = await api.client.session.prompt({
      sessionID: btwSessionId,
      parts: [{ type: "text", text } satisfies TextPartInput],
      system: BTW_SYSTEM_PROMPT,
    })
    const parts = (res.data?.parts ?? []) as Part[]
    return textOf(parts) || "(No response)"
  }

  function formatThread(thread: BtwEntry[]): string {
    return thread
      .map((e, i) => `**Q${i + 1}:** ${e.question}\n**A:** ${e.answer}`)
      .join("\n\n---\n\n")
  }

  // ── Dialog helpers ───────────────────────────────────────────────────────────

  function showAnswer(
    question: string,
    answer: string,
    state: BtwState,
    mainSessionId: string,
  ): void {
    const shortQ = question.length > 55 ? `${question.slice(0, 52)}...` : question
    const hint = "Enter = inject to main  |  F = follow-up  |  Esc = store for later"

    let keymapCleanup: (() => void) | undefined

    const cleanupKeymap = () => {
      keymapCleanup?.()
      keymapCleanup = undefined
    }

    api.ui.dialog.setSize("large")
    api.ui.dialog.replace(
      () =>
        api.ui.DialogAlert({
          title: `BTW: ${shortQ}`,
          message: `${answer}\n\n──────────────────────────\n${hint}`,
          onConfirm: () => {
            cleanupKeymap()
            injectToMain(state, mainSessionId, [])
          },
        }),
      cleanupKeymap,
    )

    // Register "f" key binding while this dialog is open
    keymapCleanup = api.keymap.registerLayer({
      bindings: [
        {
          key: "f",
          cmd: () => {
            cleanupKeymap()
            showFollowUpPrompt(state, mainSessionId)
          },
          desc: "BTW: follow-up question",
        },
      ],
    })

    // Safety net: clean up the layer if the plugin is torn down
    api.lifecycle.onDispose(cleanupKeymap)
  }

  function showFollowUpPrompt(state: BtwState, mainSessionId: string): void {
    api.ui.dialog.setSize("large")
    api.ui.dialog.replace(
      () =>
        api.ui.DialogPrompt({
          title: "BTW: follow-up",
          placeholder: "Ask a follow-up question...",
          onConfirm: async (followUp) => {
            if (!followUp.trim()) {
              api.ui.dialog.clear()
              return
            }
            api.ui.dialog.replace(() =>
              api.ui.DialogAlert({
                title: "BTW: thinking...",
                message: `${followUp}\n\nWaiting for response...`,
              }),
            )
            try {
              const answer = await runBtwQuery(state.sessionId, followUp, "")
              state.thread.push({ question: followUp, answer, timestamp: Date.now() })
              showAnswer(followUp, answer, state, mainSessionId)
            } catch (err) {
              api.ui.dialog.clear()
              api.ui.toast({ variant: "error", message: `BTW follow-up failed: ${err}` })
            }
          },
          onCancel: () => api.ui.dialog.clear(),
        }),
    )
  }

  async function injectToMain(
    state: BtwState,
    mainSessionId: string,
    extraInstructions: string[],
  ): Promise<void> {
    if (state.thread.length === 0) {
      api.ui.toast({ variant: "warning", message: "BTW thread is empty — nothing to inject." })
      return
    }
    const extra = extraInstructions.length > 0 ? `\n\nInstructions: ${extraInstructions.join(" ")}` : ""
    const injectText = `The following is from a parallel BTW side conversation. Please incorporate this context:\n\n${formatThread(state.thread)}${extra}`

    api.ui.dialog.clear()
    try {
      await api.client.session.prompt({
        sessionID: mainSessionId,
        parts: [{ type: "text", text: injectText } satisfies TextPartInput],
      })
    } catch (err) {
      api.ui.toast({ variant: "error", message: `BTW inject failed: ${err}` })
    }
  }

  // ── Event handler ────────────────────────────────────────────────────────────

  const cleanup = api.event.on("command.executed", async (event) => {
    const { name: cmd, sessionID: mainSessionId, arguments: rawArgs } = event.properties

    if (!cmd.startsWith("btw")) return

    const question = rawArgs.replace(/\B--save\b/, "").trim()

    // btw:clear ──────────────────────────────────────────────────────────────
    if (cmd === "btw:clear") {
      await clearBtwSession(mainSessionId)
      api.ui.toast({ variant: "info", message: "BTW thread cleared." })
      return
    }

    // btw:inject / btw:summarize — handled by server plugin; just show feedback
    if (cmd === "btw:inject" || cmd === "btw:summarize") {
      api.ui.toast({ variant: "info", message: `BTW ${cmd === "btw:inject" ? "inject" : "summary"} sent to main session.` })
      return
    }

    // btw (no question) — show thread status
    if (!question) {
      const state = btwByMain.get(mainSessionId)
      if (!state || state.thread.length === 0) {
        api.ui.toast({ variant: "info", message: "No active BTW thread. Use /btw <question> to start one." })
      } else {
        api.ui.toast({ variant: "info", message: `BTW thread: ${state.thread.length} exchange(s). Use /btw:inject to add to main context.` })
      }
      return
    }

    // btw:new ────────────────────────────────────────────────────────────────
    if (cmd === "btw:new") {
      await clearBtwSession(mainSessionId)
    }

    // btw / btw:new / btw:tangent ────────────────────────────────────────────
    const isTangent = cmd === "btw:tangent"
    const state = await getOrCreateBtwSession(mainSessionId)

    const context = isTangent ? "" : await getMainContext(mainSessionId)

    // Show loading dialog immediately
    const shortQ = question.length > 55 ? `${question.slice(0, 52)}...` : question
    api.ui.dialog.setSize("large")
    api.ui.dialog.replace(() =>
      api.ui.DialogAlert({
        title: `BTW: ${shortQ}`,
        message: "Thinking...",
      }),
    )

    try {
      const answer = await runBtwQuery(state.sessionId, question, context)
      state.thread.push({ question, answer, timestamp: Date.now() })
      showAnswer(question, answer, state, mainSessionId)
    } catch (err) {
      api.ui.dialog.clear()
      api.ui.toast({ variant: "error", message: `BTW query failed: ${err}` })
    }
  })

  api.lifecycle.onDispose(cleanup)
}
