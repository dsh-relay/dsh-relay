// Test-only ESM resolve hook for machines without DSH: routes the four
// @deepseek-ai/* packages the Host imports to the stand-ins in test/dsh-stubs.
// The real packages are used whenever DSH_INSTALL_DIR is set (dsh-resolve-hook).
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const STUBS = new Set(['dsh-tools', 'dsh-llm', 'dsh-credentials', 'schemastery'])

export async function resolve(specifier, context, nextResolve) {
  const prefix = '@deepseek-ai/'
  if (specifier.startsWith(prefix)) {
    const pkg = specifier.slice(prefix.length).split('/')[0]
    if (STUBS.has(pkg)) {
      if (specifier !== prefix + pkg) throw new Error(`no stand-in for the subpath "${specifier}"`)
      return { url: pathToFileURL(join(import.meta.dirname, 'dsh-stubs', `${pkg}.js`)).href, shortCircuit: true }
    }
    throw new Error(`"${specifier}" needs a DSH installation: run inside a DSH shell, or set DSH_INSTALL_DIR`)
  }
  return nextResolve(specifier, context)
}
