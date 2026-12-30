import type { IncomingHttpHeaders } from 'node:http'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { MESH_REQUEST_HOST } from '@wrenyard/protocol/relay'
import { hostedWebOrigin, type WebConfig } from '../config/types.mts'

export interface WebAccess {
  status: number
  corsOrigin?: string
}

export function isLoopbackWebHost(host: string | undefined, port: number | null): boolean {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`
}

/** The device call endpoint takes its identity from the signed request. */
export function allowsMeshCall(host: string | undefined, lan: boolean): boolean {
  return lan || host === MESH_REQUEST_HOST
}

/**
 * The access check of one request to the web service, by its Host:
 * - Direct loopback requests (127.0.0.1 / localhost without forwarding headers) are local to this machine;
 *   by default only the official hosted Web App (`https://app.wrenyard.com`, gated by browser Private Network Access)
 *   or explicitly configured `web.allowedOrigins` receives CORS headers.
 * - Any non-loopback or gateway-forwarded request requires a verified Cloudflare Access JWT.
 */
export function webAccess(config?: WebConfig, publicUrl?: string) {
  const issuer = config?.cfAccess && `https://${config.cfAccess.teamDomain}`
  const jwks = issuer && createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer))
  const allowedOrigins = config?.allowedOrigins ?? [hostedWebOrigin]
  return async (headers: IncomingHttpHeaders, port: number | null, documentNavigation: boolean, method?: string, readonlyMedia = false): Promise<WebAccess> => {
    const host = headers.host
    // A request that arrived through a gateway names the reserved host: it is never this device's own loopback request.
    const viaGateway = host === MESH_REQUEST_HOST
    const local = isLoopbackWebHost(host, port)
    const origin = `${local ? 'http' : 'https'}://${host}`
    const requestOrigin = headers.origin
    const corsOrigin = requestOrigin && requestOrigin !== origin && allowedOrigins.includes(requestOrigin) ? requestOrigin : undefined
    const accessRedirect = !local && documentNavigation && headers['sec-fetch-mode'] === 'navigate' && headers['sec-fetch-dest'] === 'document'
    // Browser-initiated downloads ("Save video as..." / native player download) omit Origin and send sec-fetch-site: cross-site.
    const localMediaRead = local && readonlyMedia && (method === 'GET' || method === 'HEAD')
    if ((requestOrigin !== undefined && requestOrigin !== origin && corsOrigin === undefined)
      || (headers['sec-fetch-site'] === 'cross-site' && !accessRedirect && !localMediaRead && corsOrigin === undefined)) return { status: 403 }
    if (local) {
      // A tunnel must preserve its public Host. The loopback exception is for direct requests.
      const forwarded = Object.keys(headers).some(name => name === 'forwarded' || name.startsWith('x-forwarded-') || name.startsWith('cf-'))
      return forwarded ? { status: 403 } : { status: 200, corsOrigin }
    }
    if (!viaGateway && origin !== publicUrl && !allowedOrigins.includes(origin)) return { status: 403 }
    const jwt = headers['cf-access-jwt-assertion']
    if (!config?.cfAccess || !issuer || !jwks || typeof jwt !== 'string') return { status: 401 }
    try { await jwtVerify(jwt, jwks, { issuer, audience: config.cfAccess.aud, algorithms: ['RS256'], requiredClaims: ['exp'] }) }
    catch { return { status: 401 } }
    return { status: 200, corsOrigin }
  }
}
