// Stand-in for @deepseek-ai/schemastery, used only when the tests run without
// a DSH installation (see test/register-stub-hook.mjs).
//
// DSH validates the plugin config against this schema before the Host starts.
// The Host uses one small corner of the library — string / number / boolean /
// array / object / union with `.default()` and `.required()` — and calls the
// object schema to fill defaults. That corner is implemented here; anything
// else a schema node is asked for is accepted and ignored.
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const isNode = (v) => typeof v === 'function' && v.__schemaNode

function resolveNode(node, value) {
  if (value === undefined || value === null) {
    if (node.defaults) return Array.isArray(node.defaultValue) ? [...node.defaultValue] : node.defaultValue
    if (node.isRequired) throw new TypeError(`${node.path || 'value'} is required`)
    return undefined
  }
  const fail = (want) => { throw new TypeError(`${node.path || 'value'} must be ${want}`) }
  switch (node.kind) {
    case 'string': if (typeof value !== 'string') fail('a string'); return value
    case 'number': if (typeof value !== 'number' || !Number.isFinite(value)) fail('a number'); return value
    case 'boolean': if (typeof value !== 'boolean') fail('a boolean'); return value
    case 'array': {
      if (!Array.isArray(value)) fail('an array')
      const item = node.args[0]
      return value.map((v, i) => isNode(item) ? resolveNode({ ...item.__schemaNode, path: `${node.path || 'value'}[${i}]` }, v) : v)
    }
    case 'object': {
      if (!isObject(value)) fail('an object')
      const shape = node.args[0] || {}
      const out = {}
      for (const [key, sub] of Object.entries(shape)) {
        if (!isNode(sub)) continue
        const resolved = resolveNode({ ...sub.__schemaNode, path: key }, value[key])
        if (resolved !== undefined) out[key] = resolved
      }
      return out
    }
    case 'union': {
      for (const alt of node.args[0] || []) {
        if (!isNode(alt)) { if (value === alt) return value; continue }
        try { return resolveNode(alt.__schemaNode, value) } catch { /* try the next alternative */ }
      }
      return fail('one of the allowed values')
    }
    default: return value
  }
}

function make(kind, args = [], extra = {}) {
  const node = { kind, args, defaults: false, defaultValue: undefined, isRequired: false, ...extra }
  const call = (value) => resolveNode(node, value)
  call.__schemaNode = node
  const chain = (patch) => make(kind, args, { ...node, ...patch })
  call.default = (v) => chain({ defaults: true, defaultValue: v })
  call.required = () => chain({ isRequired: true })
  // Modifiers that only describe or constrain: accepted so a schema can be built, never enforced here.
  return new Proxy(call, {
    get(target, prop) {
      if (typeof prop === 'symbol') return target[prop]
      if (prop in target) return target[prop]
      if (prop === 'then') return undefined
      return () => target
    },
  })
}

const Schema = make('any')
Schema.string = () => make('string')
Schema.number = () => make('number')
Schema.boolean = () => make('boolean')
Schema.array = (...args) => make('array', args)
Schema.object = (...args) => make('object', args)
Schema.union = (...args) => make('union', args)
export default Schema
