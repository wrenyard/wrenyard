import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Sandboxed RPC clients establish their own identity. A ticket worker's
// identity must not apply to the tests it launches.
delete process.env.WRENYARD_SCOPE
delete process.env.WRENYARD_AGENT_ACTOR
// Managed worktree roots come from the config file: tests never read the
// developer's own configuration. A test that needs roots stubs this variable.
process.env.WRENYARD_CONFIG_HOME = join(tmpdir(), `wrenyard-vitest-config-${process.pid}`)
// Pending ticket channel events live below the state root. Tests never write
// the developer's own state; a test that reads it stubs this variable.
process.env.WRENYARD_STATE_HOME = join(tmpdir(), `wrenyard-vitest-state-${process.pid}`)
