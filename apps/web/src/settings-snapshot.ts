import type { SettingsSnapshot } from './shell-contract.js';
import type { WorkspaceConfigurationSnapshot } from './shell-contract.js';

export interface HealthSnapshot {
  connected: boolean;
  /** The transport was open but the health reply missed its deadline. */
  unresponsive?: boolean;
  runtimeMode?: 'source' | 'installed';
  uptimeMs?: number;
}

export interface SettingsSnapshotOptions {
  endpoint: string;
  workspace: WorkspaceConfigurationSnapshot;
  wrenyardVersion: string;
  readHealth(): Promise<HealthSnapshot>;
}

/**
 * Build the read-only Web settings projection. Credential values are
 * reduced to booleans here so the renderer can never receive a secret.
 */
export async function buildSettingsSnapshot(options: SettingsSnapshotOptions): Promise<SettingsSnapshot> {
  const health = await options.readHealth().catch((): HealthSnapshot => ({ connected: false }));

  return {
    service: {
      status: health.unresponsive ? 'unresponsive' : health.connected ? 'connected' : 'unavailable',
      endpoint: options.endpoint,
      workspace: options.workspace,
      ...(health.connected && health.runtimeMode ? { runtimeMode: health.runtimeMode } : {}),
      ...(typeof health.uptimeMs === 'number' ? { uptimeMs: health.uptimeMs } : {}),
    },
    about: {
      wrenyardVersion: options.wrenyardVersion,
    },
  };
}
