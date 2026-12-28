import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Ajv } from 'ajv'
import { expect, it, vi } from 'vitest'
import { writeManagedBashExtension } from '../lib/daemon/execution/drivers/pi/managed-bash-extension.mts'

const execute = vi.hoisted(() => vi.fn())
vi.mock('@earendil-works/pi-coding-agent', () => ({
  createBashTool: () => ({
    name: 'bash',
    parameters: {
      type: 'object', additionalProperties: false, required: ['command'],
      properties: { command: { type: 'string' }, timeout: { type: 'number' } },
    },
    execute,
  }),
}))

it('accepts an optional bash summary without changing native execution or output', async ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'managed-bash-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'managed-bash.mjs')
  writeManagedBashExtension(path)
  const { default: register } = await import(path)
  const registerTool = vi.fn()
  register({ registerTool })
  const [bash] = registerTool.mock.calls[0]
  const validate = new Ajv().compile(bash.parameters)
  const params = { command: 'printf hello', timeout: 2 }
  const output = { content: [{ type: 'text', text: 'hello' }] }
  execute.mockResolvedValue(output)
  for (const args of [params, { ...params, summary: 'Print greeting' }]) {
    expect(validate(args)).toBe(true)
    await expect(bash.execute('call', args)).resolves.toBe(output)
    expect(execute).toHaveBeenLastCalledWith('call', params, undefined, undefined, undefined)
  }
  expect(validate({ ...params, summary: 42 })).toBe(false)
  expect(validate({ summary: 'Print greeting' })).toBe(false)
})
