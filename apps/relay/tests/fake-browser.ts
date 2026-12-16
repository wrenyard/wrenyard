// The browser side of the relay, played by `node:http`: requests are read to the end, or piece by
// piece while a test decides when to read and when to drop the connection.
import { request, type Agent, type IncomingHttpHeaders, type IncomingMessage } from 'node:http'

export interface Reply {
  status: number
  /** Header names are lowercase; a repeated header is an array. */
  headers: IncomingHttpHeaders
  /** Header names and values in the order the relay wrote them. */
  rawHeaders: string[]
  body: Buffer
  /** `body` decoded as UTF-8. */
  text: string
}

export interface RequestOptions { method?: string; headers?: Record<string, string>; body?: Buffer; agent?: Agent }

/** One request whose response is read to its end. */
export function exchange(url: string, options: RequestOptions = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: options.method, headers: options.headers, agent: options.agent }, res => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      res.on('end', () => {
        const body = Buffer.concat(chunks)
        resolve({ status: res.statusCode!, headers: res.headers, rawHeaders: res.rawHeaders, body, text: body.toString() })
      })
      // A connection the relay cuts ends without `end`.
      const dropped = () => { reject(new Error('The relay dropped the response.')) }
      res.on('error', dropped)
      res.on('aborted', dropped)
      res.on('close', () => { if (!res.complete) dropped() })
    })
    req.on('error', reject)
    req.end(options.body)
  })
}

/** A POST whose body the caller writes in parts; `end` finishes it and reads the whole response. */
export interface BrowserUpload {
  write(chunk: Buffer): void
  end(): Promise<Reply>
}

export function openUpload(url: string, headers: Record<string, string>): BrowserUpload {
  const req = request(url, { method: 'POST', headers })
  const reply = new Promise<Reply>((resolve, reject) => {
    req.on('error', reject)
    req.on('response', (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      res.on('error', reject)
      res.on('aborted', () => { reject(new Error('The relay dropped the response.')) })
      res.on('end', () => {
        const body = Buffer.concat(chunks)
        resolve({ status: res.statusCode!, headers: res.headers, rawHeaders: res.rawHeaders, body, text: body.toString() })
      })
    })
  })
  return { write: chunk => { req.write(chunk) }, end: () => { req.end(); return reply } }
}

export interface BrowserStream {
  /** The status and headers of the response. */
  response: Promise<Pick<Reply, 'status' | 'headers' | 'rawHeaders'>>
  /** The next body chunk, waiting for one to arrive; undefined once the response is over. */
  next(): Promise<Buffer | undefined>
  /** `complete` after the last byte of the response; `dropped` when the relay cut the connection. */
  ended: Promise<'complete' | 'dropped'>
  pause(): void
  resume(): void
  /** Drop the connection the way a browser does when its page closes. */
  drop(): void
}

export function openStream(url: string, options: RequestOptions = {}): BrowserStream {
  const req = request(url, { method: options.method, headers: options.headers, agent: options.agent })
  const chunks: Buffer[] = []
  const readers: ((chunk: Buffer | undefined) => void)[] = []
  let incoming: IncomingMessage | undefined
  let settle: (outcome: 'complete' | 'dropped') => void = () => {}
  const ended = new Promise<'complete' | 'dropped'>(resolve => { settle = resolve })
  const response = new Promise<Pick<Reply, 'status' | 'headers' | 'rawHeaders'>>((resolve, reject) => {
    req.on('error', reject)
    req.on('response', res => {
      incoming = res
      resolve({ status: res.statusCode!, headers: res.headers, rawHeaders: res.rawHeaders })
      const finish = (outcome: 'complete' | 'dropped') => {
        settle(outcome)
        for (const reader of readers.splice(0)) reader(undefined)
      }
      res.on('data', (chunk: Buffer) => {
        const reader = readers.shift()
        if (reader) reader(chunk)
        else chunks.push(chunk)
      })
      res.on('end', () => { finish('complete') })
      res.on('aborted', () => { finish('dropped') })
      res.on('error', () => { finish('dropped') })
    })
  })
  req.end(options.body)
  return {
    response, ended,
    next: () => {
      const chunk = chunks.shift()
      if (chunk) return Promise.resolve(chunk)
      if (incoming?.readableEnded || incoming?.destroyed) return Promise.resolve(undefined)
      return new Promise(resolve => { readers.push(resolve) })
    },
    pause: () => { incoming?.pause() },
    resume: () => { incoming?.resume() },
    // Once the request body is written Node has already destroyed the request object, so the socket itself is closed.
    drop: () => { const socket = incoming?.socket ?? req.socket; if (socket) socket.destroy(); else req.destroy() },
  }
}
