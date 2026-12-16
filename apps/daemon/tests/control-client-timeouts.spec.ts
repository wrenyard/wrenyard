// Source: docs/specs/2026-12-07/wrenyard-v2-worktree-pool-and-hierarchy.md, section 12.6 and acceptance point C1.
import { describe, expect, it } from 'vitest'
import { WrenyardClient, type WrenyardClientRpc, type WrenyardRequestOptions } from '../lib/control/client.mts'

interface RecordedRequest {
  readonly method: string
  readonly options: WrenyardRequestOptions | undefined
}

/** A client whose RPC records the options of every request and leaves it in flight. */
function recordingClient(): { client: WrenyardClient; optionsFor: (method: string) => WrenyardRequestOptions | undefined } {
  const requests: RecordedRequest[] = []
  const rpc: WrenyardClientRpc = {
    request<TResult>(method: string, _params?: unknown, options?: WrenyardRequestOptions): Promise<TResult> {
      requests.push({ method, options })
      return new Promise<never>(() => {})
    },
    close() {},
    dispose() {},
  }
  const optionsFor = (method: string): WrenyardRequestOptions | undefined => {
    const recorded = requests.filter((request) => request.method === method)
    expect(recorded).toHaveLength(1)
    return recorded[0]?.options
  }
  return { client: new WrenyardClient(rpc), optionsFor }
}

describe('WrenyardClient request timeouts', () => {
  const worktree = { project: 'demo', worktree_id: 'wt1' }

  it('uses the shared one-hour timeout for worktree create, remove, merge and rebase', () => {
    const { client, optionsFor } = recordingClient()
    void client.project.worktree.create(worktree)
    void client.project.worktree.remove(worktree)
    void client.project.worktree.merge(worktree)
    void client.project.worktree.rebase(worktree)
    for (const method of ['project.worktree.create', 'project.worktree.remove', 'project.worktree.merge', 'project.worktree.rebase']) {
      expect(optionsFor(method)).toEqual({ timeoutMs: 3_600_000 })
    }
  })

  it('keeps the default timeout for project list and worktree list', () => {
    const { client, optionsFor } = recordingClient()
    void client.project.list()
    void client.project.worktree.list({ project: 'demo' })
    expect(optionsFor('project.list')).toBeUndefined()
    expect(optionsFor('project.worktree.list')).toBeUndefined()
  })

  it('disables the client timer for router.tick', () => {
    const { client, optionsFor } = recordingClient()
    void client.ticketRequest('router.tick', {})
    expect(optionsFor('router.tick')).toEqual({ timeoutMs: null })
  })
})
