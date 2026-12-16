import { createWebSession } from './web-session';

let session: ReturnType<typeof createWebSession> | undefined;
export function getSessionBridge() {
  return session ??= createWebSession();
}
