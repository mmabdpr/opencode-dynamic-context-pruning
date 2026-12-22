import assert from "node:assert/strict"
import test from "node:test"
import { isIgnoredUserMessage } from "../lib/messages/query"
import type { WithParts } from "../lib/state"

function buildMessage(role: "user" | "assistant", parts: WithParts["parts"]): WithParts {
    const sessionID = "ses_message_utils"

    const info =
        role === "user"
            ? {
                  id: `msg-${role}`,
                  role,
                  sessionID,
                  agent: "assistant",
                  model: {
                      providerID: "anthropic",
                      modelID: "claude-test",
                  },
                  time: { created: 1 },
              }
            : {
                  id: `msg-${role}`,
                  role,
                  sessionID,
                  agent: "assistant",
                  time: { created: 1 },
              }

    return {
        info: info as WithParts["info"],
        parts,
    }
}

test("isIgnoredUserMessage only ignores user messages", () => {
    const ignoredUserMessage = buildMessage("user", [])
    const assistantMessage = buildMessage("assistant", [])

    assert.equal(isIgnoredUserMessage(ignoredUserMessage), true)
    assert.equal(isIgnoredUserMessage(assistantMessage), false)
})

test("isIgnoredUserMessage classifies empty, all-ignored, and mixed user parts deterministically", () => {
    const textPart = (id: string, ignored?: boolean): WithParts["parts"][number] =>
        ({
            id,
            sessionID: "ses_message_utils",
            messageID: "msg-user",
            type: "text",
            text: id,
            ...(ignored === undefined ? {} : { ignored }),
        }) as WithParts["parts"][number]

    assert.equal(isIgnoredUserMessage(buildMessage("user", [textPart("empty-text")])), false)
    assert.equal(
        isIgnoredUserMessage(
            buildMessage("user", [textPart("ignored-a", true), textPart("ignored-b", true)]),
        ),
        true,
    )
    assert.equal(
        isIgnoredUserMessage(
            buildMessage("user", [textPart("visible"), textPart("ignored", true)]),
        ),
        false,
    )
    assert.equal(
        isIgnoredUserMessage({
            info: buildMessage("user", []).info,
            parts: null,
        } as unknown as WithParts),
        false,
    )
})
