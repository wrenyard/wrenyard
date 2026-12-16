// Each site count is exact. Reduce or remove its entry as the call sites migrate.
export const daemonBlockingExceptions = {
  'apps/daemon/lib/core/project/local-branch.mts': {
    migration: 'Project worktrees and Git queries',
    sites: [['localBranch', 'runGitSync', 1]],
  },
  'apps/daemon/lib/core/ticket/persistence.mts': {
    migration: 'Board writes and lock acquisition',
    sites: [
      ['retryTransientFs', 'Atomics.wait', 1],
      ['acquireBoardLock', 'Atomics.wait', 1],
    ],
  },
  'apps/daemon/lib/core/ticket/store.mts': {
    migration: 'Board writes and delivery target validation',
    sites: [
      ['TicketBoard.normalizeDeliveryTarget', 'runGitSync', 1],
      ['TicketBoard.checkLocalDeliveryTarget', 'runGitSync', 1],
    ],
  },
  'apps/daemon/lib/core/vcs/git.mts': {
    migration: 'Project worktrees and Git queries',
    sites: [['runGitSync', 'child_process.spawnSync', 1]],
  },
  'packages/execution/src/priority.ts': {
    migration: 'Synchronous Git and worktree volume detection',
    sites: [['spawnBatchSync', 'child_process.spawnSync', 2]],
  },
};
