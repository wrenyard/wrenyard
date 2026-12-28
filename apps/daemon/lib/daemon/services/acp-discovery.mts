/**
 * Discovery of the ACP clients installed on this machine for the model catalog.
 *
 * Delegates all client-specific ACP discovery and handshakes to the execution
 * layer (`execution/index.mts`), keeping `@wrenyard/client-acp` encapsulated
 * inside `execution/drivers/acp/`.
 */
import {
  acpHandshake,
  discoverAcpCatalog,
  summarizeAcpProbe,
  type AcpDiscoveryOptions,
  type AcpDiscoveryResult,
} from '../execution/index.mts'

export { acpHandshake, summarizeAcpProbe as summarizeProbe, type AcpDiscoveryOptions }

/** One discovery pass over the built-in registry plus `acp.clients`. */
export function discoverCatalogAcp(options: AcpDiscoveryOptions = {}): Promise<AcpDiscoveryResult> {
  return discoverAcpCatalog(options)
}
