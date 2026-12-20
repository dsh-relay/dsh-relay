// Test-only: register the stand-in hook for the four DSH packages the Host
// imports, for test runs on a machine without DSH (plain `bash test/run.sh`).
import { register } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

register(pathToFileURL(join(import.meta.dirname, 'dsh-stub-hook.mjs')))
