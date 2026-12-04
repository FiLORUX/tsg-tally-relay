// The TSL UMD 5.0 listeners: UDP and TCP on one port, IPv4. Both are bound
// before the relay is contacted, so a second sharer on the same port fails
// here and never touches the relay. TSL has no authentication: any host that
// reaches the port sets the tally, which is why every sender is shown and
// why --bind and --from exist.

import dgram from 'node:dgram';
import net from 'node:net';
import { networkInterfaces } from 'node:os';

import { Deframer } from './tsl.js';

/** TCP connections kept at once; a further one evicts the oldest, so idle sockets cannot lock out a sender. */
export const MAX_TCP = 8;

/** A listener problem: the sharer cannot start (exit 3). */
export class SourceError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

/** The IPv4 addresses this host listens on: `bind`, or every external one. */
export function listeningAddresses(bind, interfaces = networkInterfaces()) {
  if (bind && bind !== '0.0.0.0') return [bind];
  const out = [];
  for (const list of Object.values(interfaces)) {
    for (const entry of list ?? []) if (entry.family === 'IPv4' && !entry.internal) out.push(entry.address);
  }
  return out;
}

/** Private (RFC 1918), shared (RFC 6598, CGNAT), link-local or loopback. */
export function isLocalAddress(address) {
  const [a, b] = address.split('.').map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254);
}

export function isIPv4(text) {
  return net.isIPv4(text);
}

/**
 * Binds UDP and TCP on `port` (and `bind`). Every read goes through
 * `engine.read()` before its bytes are used; packets from a read it drops
 * are deframed (TCP framing must stay in step) and discarded. A TCP
 * connection accepted counts as a read, and is closed unread while reads
 * are dropped; every TCP connection is closed when the engine discards its
 * table, so nothing a sender queued before is ever read. The sender
 * connects again and sends its current state. `onFailure` is called once if
 * a listener fails after binding.
 */
export async function listen({ port, bind = '0.0.0.0', engine, allowed = null, onFailure = () => {} }) {
  const udp = dgram.createSocket({ type: 'udp4', reuseAddr: false });
  const connections = [];
  const tcp = net.createServer((socket) => {
    const address = socket.remoteAddress ?? '';
    if (allowed && !allowed.has(address)) {
      engine.refuse(address, 'sender');
      socket.destroy();
      return;
    }
    // Bytes may have waited on this connection before it was accepted.
    if (engine.read() === null) {
      socket.destroy();
      return;
    }
    if (connections.length >= MAX_TCP) connections.shift().destroy();
    connections.push(socket);
    const deframer = new Deframer();
    socket.on('data', (chunk) => {
      const at = engine.read();
      const packets = deframer.feed(chunk);
      if (at === null) return;
      for (const packet of packets) engine.packet(packet, address, at);
    });
    const forget = () => {
      const index = connections.indexOf(socket);
      if (index >= 0) connections.splice(index, 1);
    };
    socket.on('close', forget);
    socket.on('error', forget);
  });

  engine.onDiscard = () => {
    for (const socket of connections.splice(0)) socket.destroy();
  };

  udp.on('message', (message, remote) => {
    const at = engine.read();
    if (at === null) return;
    engine.packet(new Uint8Array(message.buffer, message.byteOffset, message.byteLength), remote.address, at);
  });

  await new Promise((resolve, reject) => {
    udp.once('error', (error) => reject(new SourceError(`UDP port ${port}: ${describe(error)}`, error.code)));
    udp.bind({ port, address: bind, exclusive: true }, resolve);
  });
  try {
    await new Promise((resolve, reject) => {
      tcp.once('error', (error) => reject(new SourceError(`TCP port ${port}: ${describe(error)}`, error.code)));
      tcp.listen({ port, host: bind, exclusive: true }, resolve);
    });
  } catch (error) {
    udp.close();
    throw error;
  }
  let failed = false;
  const fail = (transport) => (error) => {
    if (failed) return;
    failed = true;
    onFailure(new SourceError(`${transport} port ${port}: ${describe(error)}`, error.code));
  };
  udp.on('error', fail('UDP'));
  tcp.on('error', fail('TCP'));

  return {
    close() {
      for (const socket of connections.splice(0)) socket.destroy();
      udp.close();
      tcp.close();
    },
    get connections() {
      return connections.length;
    },
  };
}

function describe(error) {
  if (error.code === 'EADDRINUSE') return 'in use';
  if (error.code === 'EACCES') return 'not permitted';
  if (error.code === 'EADDRNOTAVAIL') return 'address not on this host';
  return error.code ?? 'failed';
}
