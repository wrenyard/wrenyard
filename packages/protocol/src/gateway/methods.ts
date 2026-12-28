import type { RpcMethod } from '../common/methods.ts'
import type { GatewayModelDirectory } from '@wrenyard/ai-protocol'
import type {
  GatewayConnectionParams,
  GatewayHealthParams,
  GatewayHealthResult,
  GatewaySettings,
  GatewaySettingsParams,
  GatewaySettingsSaveInput,
  GatewaySettingsSaveResult,
} from './types.ts'

export interface GatewayMethods {
  'gateway.connection': RpcMethod<GatewayConnectionParams, GatewayModelDirectory>
  'gateway.settings': RpcMethod<GatewaySettingsParams, GatewaySettings>
  'gateway.settings.save': RpcMethod<GatewaySettingsSaveInput, GatewaySettingsSaveResult>
  'gateway.health': RpcMethod<GatewayHealthParams, GatewayHealthResult>
}
