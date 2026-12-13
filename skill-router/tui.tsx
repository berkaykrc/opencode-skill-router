import { Plugin } from "@opencode/plugin/tui"

// Server part asks in controlled mode by creating a form with this
// title and field key during prompt admission. Forms created during
// admission are not rendered by the host TUI, so this part renders
// itself and replies. Selection uses the promise-based native
// select dialog from the TUI plugin docs (Dialogs section):
// Enter or clicking an option resolves the selected value, and
// Escape, clear(), or showing another dialog resolves undefined.
// See skill-router/index.ts.
const FORM_TITLE = "Skill router"
const FORM_FIELD_KEY = "skill"

interface PickOption {
  title: string
  value: string
  description?: string
}

// TUI part: toast on every skill activation and a persistent status
// showing the last activated skill for the current session. The event
// also fires for manual @skill loads, so the status reads "skill:".
export default Plugin.define({
  id: "skill-router",
  setup(context) {
    const [lastSkill, updateLastSkill] = context.storage.memory("last-skill", {
      initial: {} as Record<string, string>,
    })

    const showSkill = (sessionID: string, label: string) => {
      if (lastSkill[sessionID] === label) return
      updateLastSkill((draft) => {
        draft[sessionID] = label
      })
      context.ui.toast.show({ message: `skill-router: ${label}` })
    }

    const unsubscribe = context.data.on("session.skill.activated", (event) => {
      const { sessionID, id } = event.data ?? {}
      if (
        typeof sessionID !== "string" || sessionID.length === 0 ||
        typeof id !== "string" || id.length === 0
      ) return
      showSkill(sessionID, id)
    })

    // Router preload sends no session.skill.activated event. The
    // enqueued user payload carries the resolved skills instead.
    const unsubscribeInbox = context.data.on("session.inbox.enqueued", (event) => {
      const { sessionID, item } = event.data ?? {}
      if (typeof sessionID !== "string" || sessionID.length === 0) return
      if (!item || typeof item !== "object" || item.type !== "user") return
      const payload = item.payload
      const skills = payload && typeof payload === "object" ? payload.skills : undefined
      if (!Array.isArray(skills) || skills.length === 0) return
      const ids = skills
        .map((skill) => (skill && typeof skill === "object" ? skill.id : undefined))
        .filter((id) => typeof id === "string" && id.length > 0)
      if (ids.length === 0) return
      showSkill(sessionID, ids.join(", "))
    })

    const showingForms = new Set<string>()

    const showForm = async (form: unknown): Promise<void> => {
      if (!form || typeof form !== "object") return
      const record = form as Record<string, unknown>
      if (record.title !== FORM_TITLE) return
      const formID = record.id
      const sessionID = record.sessionID
      if (typeof formID !== "string" || formID.length === 0) return
      if (typeof sessionID !== "string" || sessionID.length === 0) return
      if (showingForms.has(formID)) return
      const fields = Array.isArray(record.fields) ? record.fields : []
      const field = fields.find(
        (item) => item && typeof item === "object" && (item as Record<string, unknown>).key === FORM_FIELD_KEY,
      )
      const rawOptions =
        field && Array.isArray((field as Record<string, unknown>).options)
          ? ((field as Record<string, unknown>).options as unknown[])
          : []
      const options: PickOption[] = []
      for (const item of rawOptions) {
        if (!item || typeof item !== "object") continue
        const option = item as Record<string, unknown>
        if (typeof option.value !== "string" || typeof option.label !== "string") continue
        const entry: PickOption = {
          title: option.label,
          value: option.value,
        }
        if (typeof option.description === "string") entry.description = option.description
        options.push(entry)
      }
      if (options.length === 0) return
      showingForms.add(formID)
      try {
        if (typeof context.attention?.notify === "function") {
          void context.attention
            .notify({
              title: FORM_TITLE,
              message: options[0]?.title ? `Pick a skill: ${options[0].title}` : "Pick a skill to load",
              notification: { when: "blurred" },
              sound: { name: "question", volume: 0.5, when: "blurred" },
            })
            .catch(() => undefined)
        }
      } catch {
        // Attention is best-effort; the dialog below still settles the form.
      }
      try {
        const choice = await context.ui.dialog.select({ title: FORM_TITLE, options })
        if (typeof choice === "string" && options.some((option) => option.value === choice)) {
          await context.data.session.form.reply({
            sessionID,
            formID,
            answer: { [FORM_FIELD_KEY]: choice },
          })
        } else {
          await context.data.session.form.cancel({ sessionID, formID, message: "No selection" })
        }
      } catch {
        // Already settled or host gone; server side times out and loads nothing.
      } finally {
        showingForms.delete(formID)
      }
    }

    const unsubscribeForm = context.data.on("form.created", (event) => {
      void showForm(event.data?.form).catch(() => undefined)
    })

    const unregister = context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => {
        // Read the store inside the JSX child so Solid's compiled child
        // getter tracks it and re-renders on mutation.
        return <text>{(() => {
          const id = input.sessionID ? lastSkill[input.sessionID] : undefined
          return id ? `skill: ${id}` : ""
        })()}</text>
      },
    })

    return () => {
      unsubscribe()
      unsubscribeInbox()
      unsubscribeForm()
      unregister()
    }
  },
})
