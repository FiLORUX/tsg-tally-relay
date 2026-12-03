// The Thåst Tally relay (docs/THAST-TALLY-RELAY-SPEC.md). It routes a
// WebSocket to its room, after proving that a publisher owns the room it
// names, and serves the few static answers a join link needs. It logs no
// request: paths carry room ids and headers carry tokens.

import { equal, fromBase64Url } from '../protocol/bytes.js';
import { ROOM_ID_BYTES } from '../protocol/constants.js';
import { roomIdFor } from '../protocol/crypto.js';
import { association, httpsRedirect, landing, script } from './pages.js';
import { bearer, refuse, TallyRoom } from './room.js';

export { TallyRoom };

const ROOM_PATH = /^\/v1\/rooms\/([A-Za-z0-9_-]+)\/(publish|watch)$/;

export default {
  async fetch(request, env) {
    const redirect = httpsRedirect(request);
    if (redirect) return redirect;
    const url = new URL(request.url);
    if (request.method !== 'GET' && request.method !== 'HEAD') return refuse(405, 'Only GET is served.');

    const room = ROOM_PATH.exec(url.pathname);
    if (room) return join(request, env, room[1], room[2]);

    switch (url.pathname) {
      case '/.well-known/apple-app-site-association':
        return association(env);
      case '/':
      case '/j':
        return landing(env);
      case '/join.js':
        return script();
      case '/health':
        return Response.json({ service: 'thast-tally-relay', protocol: 1 }, { headers: { 'Cache-Control': 'no-store' } });
      default:
        return refuse(404, 'Not found.');
    }
  },
};

async function join(request, env, roomText, role) {
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return refuse(426, 'A WebSocket is expected.');
  const roomId = fromBase64Url(roomText, ROOM_ID_BYTES);
  if (!roomId) return refuse(404, 'Not found.');
  const token = bearer(request);
  if (!token) return refuse(401, 'A token is required.');
  // Optional, where the account has the rate limiting binding: slows one
  // address that opens connections without end.
  if (env.CONNECT_LIMIT) {
    const { success } = await env.CONNECT_LIMIT.limit({ key: request.headers.get('CF-Connecting-IP') ?? 'unknown' });
    if (!success) return refuse(429, 'Too many connections. Try again shortly.');
  }
  // Checked here, so a stranger's guess never creates or wakes a room.
  if (role === 'publish' && !equal(await roomIdFor(token), roomId)) return refuse(403, 'This token does not own the room.');
  return env.ROOMS.get(env.ROOMS.idFromName(roomText)).fetch(request);
}
