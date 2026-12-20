// Stand-in for @deepseek-ai/dsh-tools, used only when the tests run without a
// DSH installation (see test/register-stub-hook.mjs).
//
// The real defineTool turns the tool's `parameters` into JSON Schema and wraps
// `execute` so that bad arguments are reported before the tool's own code
// runs. This keeps that contract (required fields, basic types, one readable
// violation per problem) and skips the full JSON Schema validation.
export class ToolArgsError extends Error {
  constructor(violations) {
    const list = Array.isArray(violations) ? violations.map(String) : [String(violations)]
    super(list.join('; '))
    this.name = 'ToolArgsError'
    this.violations = list
  }
}
export class ToolContextUnavailableError extends Error {
  constructor(message) { super(message); this.name = 'ToolContextUnavailableError' }
}

const TYPES = {
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  boolean: (v) => typeof v === 'boolean',
  array: (v) => Array.isArray(v),
  object: (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v),
}

export const defineTool = (options) => {
  const userExecute = options.execute
  const props = options.parameters && typeof options.parameters === 'object' ? options.parameters : {}
  const validate = (args) => {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return ['arguments must be an object']
    const out = []
    for (const [name, spec] of Object.entries(props)) {
      const type = String((spec && spec.type) || 'string')
      const value = args[name]
      if (value === undefined || value === null) {
        if (spec && spec.required) out.push(`${name} is required`)
      } else if (TYPES[type] && !TYPES[type](value)) {
        out.push(`${name} must be a ${type}`)
      }
    }
    return out
  }
  return {
    ...options,
    output: options.output,
    async execute(args, exec) {
      const violations = validate(args)
      if (violations.length > 0) throw new ToolArgsError(violations)
      return userExecute(args, exec)
    },
  }
}
