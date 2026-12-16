import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve, sep } from 'node:path'
import { checkChannelFileSize } from '../channel-attachments.mts'
import { KEY_PATTERN } from '../../../core/ticket/persistence.mts'
import { isContained } from './config.mts'

const DOT_NAME = /^\.(?:ssh|aws|gnupg|git|config|kube|env.*|npmrc|netrc)$/i
const KEY_FILE = /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:\.[^.]+)?|.+\.pem|.+\.key|.+\.p12|.+\.pfx)$/i
const CREDENTIAL_NAME = String.raw`(?:credentials?|secrets?|passwords?|tokens?|private[-_ ]?keys?|api[-_ ]?keys?|auth)`
/** A credential name, alone or as a file: `tokens`, `auth.json`, `api_token.txt`, `gcp-credentials.json`. The same words inside an ordinary name (`auth-service`, `design-tokens`) are not a credential. */
const CREDENTIAL_FILE = new RegExp(String.raw`^(?:${CREDENTIAL_NAME}(?:\.[^./]+)?|(?:[^._ -]+[._ -])+${CREDENTIAL_NAME}\.[^./]+)$`, 'i')

function sensitiveSegment(segment: string): boolean {
  return DOT_NAME.test(segment) || KEY_FILE.test(segment) || CREDENTIAL_FILE.test(segment)
}

/** Which tickets' evidence a message may attach: `<state>/evidence/<KEY>/…` for the keys `ownsTicket` accepts. Without a scope no state file is readable. A scoped Bot also names the other local files it may attach; an all-projects sender has no such limit. */
export interface MessageAttachmentScope {
  ownsTicket(key: string): Promise<boolean>
  /** Whether a file below an already resolved `root` may be attached; a refusal reports the file as missing. */
  allowsPath?(root: string, file: string): Promise<boolean>
}

/**
 * Read one local file for a Bot message. Every segment the Bot wrote is checked, and so is
 * the path below the matched root; the root's own ancestors are not, so a workspace or
 * temporary directory named `auth-service` keeps working. State content other than scoped
 * ticket evidence (attachments, sessions, configuration) is never readable.
 */
export async function readMessageAttachment(workspace: string, state: string, input: string, scope?: MessageAttachmentScope) {
  const denied = new Error('Attachment path is not allowed')
  const path = resolve(workspace, input)
  const name = basename(path)
  if (!name || ['', '.', '..'].includes(name)) throw new Error('Attachment file not found')
  if (input.split(/[\\/]/).some(part => part === '..' || sensitiveSegment(part))) throw denied
  const stateRoot = await realpath(state).catch(() => resolve(state))
  const roots = [state, workspace, tmpdir(), ...(process.platform === 'win32' ? [] : ['/tmp'])]
  let file: string | undefined
  let below: string | undefined
  let root: string | undefined
  for (const candidate of roots) {
    const realRoot = await realpath(candidate).catch(() => undefined)
    if (!realRoot || !isContained(candidate, path)) continue
    root = candidate
    below = relative(candidate, path)
    file = join(realRoot, below)
    break
  }
  if (!file || !below || below.split(sep).some(sensitiveSegment)) throw denied
  const scoped = scope?.allowsPath ? (file: string) => scope.allowsPath!(root!, file) : undefined
  if (isContained(stateRoot, file)) {
    const [key] = relative(join(stateRoot, 'evidence'), file).split(sep)
    const evidence = KEY_PATTERN.test(key) && !!scope && await scope.ownsTicket(key)
    if (!evidence && !(scoped && await scoped(file))) throw denied
  } else if (scoped && !await scoped(file)) {
    // A path outside the Bot's scope is reported exactly like a missing file, so its existence stays hidden.
    throw new Error(`Attachment file not found: ${name}`)
  }
  if (await realpath(file).catch(() => undefined) !== file) {
    await stat(file).catch(() => { throw new Error(`Attachment file not found: ${name}`) })
    throw denied
  }
  // Attachments must not bypass private memory access, even for all-projects Bots.
  const [top, , child] = relative(await realpath(workspace), file).toLowerCase().split(sep)
  if (top === 'memory.md' || top === 'memories' || (top === 'bots' && (child === 'memory.md' || child === 'memory'))) throw denied
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    const current = await stat(file)
    if (!info.isFile() || info.nlink !== 1 || info.dev !== current.dev || info.ino !== current.ino || await realpath(file) !== file) throw denied
    checkChannelFileSize(name, info.size)
    const data = await handle.readFile()
    if (data.length !== info.size) throw new Error(`Attachment changed while reading: ${name}`)
    return { name, data }
  } finally { await handle.close() }
}
