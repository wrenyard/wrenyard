import { hkdfSync } from 'node:crypto'
import { MESH_KEY_INFOS, type MeshKeyPurpose } from '@wrenyard/protocol/mesh'

/**
 * One subkey of the shared credential: HKDF-SHA256 with an empty salt and 32 bytes of output. The credential
 * itself stays in `config.json`; a service that sees one subkey, such as the directory service or a gateway,
 * can derive neither another subkey nor the credential.
 */
export function deriveMeshKey(meshToken: string, purpose: MeshKeyPurpose): Buffer {
  return Buffer.from(hkdfSync('sha256', meshToken, '', MESH_KEY_INFOS[purpose], 32))
}
