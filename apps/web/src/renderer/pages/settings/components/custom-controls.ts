import type { ComponentType } from 'react';
import {
  AboutDiagnosticsControl,
  AboutWrenyardVersionControl,
} from './AboutSettings.js';
import { BotAlertSettings } from './BotAlertSettings.js';
import { ConnectionCustomNodesControl, ConnectionNodesControl } from './ConnectionSettings.js';
import {
  DaemonControl,
  EndpointControl,
  ServiceControl,
  WorkspaceControl,
} from './RuntimeSettings.js';
import type { CustomControlKey } from '../model/registry.js';

/**
 * Upper-layer resolution for the registry's pure-data custom control keys. The
 * model (`model/registry.ts`) stores only the `CustomControlKey` string; this
 * map lives in the component layer so the registry stays free of UI imports.
 */
export const CUSTOM_CONTROLS: Readonly<Record<CustomControlKey, ComponentType>> = {
  aboutDiagnostics: AboutDiagnosticsControl,
  aboutWrenyardVersion: AboutWrenyardVersionControl,
  botAlerts: BotAlertSettings,
  connectionNodes: ConnectionNodesControl,
  connectionCustom: ConnectionCustomNodesControl,
  daemon: DaemonControl,
  endpoint: EndpointControl,
  service: ServiceControl,
  workspace: WorkspaceControl,
};
