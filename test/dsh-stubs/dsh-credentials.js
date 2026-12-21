// Stand-in for @deepseek-ai/dsh-credentials, used only when the tests run
// without a DSH installation (see test/register-stub-hook.mjs). A credential
// reference is a validated environment-variable-like name.
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
export const isCredentialRefName = (value) => typeof value === 'string' && REF_PATTERN.test(value)
export const credentialRef = (value) => {
  if (!isCredentialRefName(value)) throw new TypeError(`credential ref "${value}" must match ${String(REF_PATTERN)}`)
  return value
}
