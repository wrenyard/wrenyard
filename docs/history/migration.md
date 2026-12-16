# Upgrading Wrenyard

For [managed nodes](../guides/self-hosting.md#automatic-updates-for-managed-nodes),
check `selfUpdate` in `wrenyard daemon status --json`. The launcher switches
versions and resumes paused work automatically.

## Source installations

1. Build the new revision in a separate checkout with `pnpm install --frozen-lockfile`
   and `pnpm pack:rsi`.
2. Stop the daemon through its service manager or run `wrenyard daemon stop`.
3. Replace `release/rsi/` as a unit so the CLI, daemon and Web App match.
   Keep the workspace, configuration and state directories in place.
4. Start the service or run `wrenyard daemon run`. Verify the installation
   with `wrenyard doctor` and `wrenyard daemon status --json`.
