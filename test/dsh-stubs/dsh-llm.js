// Stand-in for @deepseek-ai/dsh-llm, used only when the tests run without a
// DSH installation (see test/register-stub-hook.mjs). DSH's real helper builds
// an immutable user message with a stable identity; the tests only read the
// content and source, so the shape is kept and the message is frozen.
let seq = 0
export const createUserMessage = (input) => Object.freeze({ id: `stub-user-${++seq}`, createdAt: Date.now(), ...input, role: 'user' })
