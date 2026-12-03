// Key derivation and sealing for relay protocol version 1, on WebCrypto.
// Every step has a CryptoKit equivalent: SHA256, HKDF<SHA256> and AES.GCM.
// The relay imports only the hashing half; it never holds a room secret.

import { concat, utf8 } from './bytes.js';
import { HEADER_BYTES, ROOM_ID_BYTES, TAG_BYTES } from './constants.js';

const LABEL_ROOM = utf8('thast-tally/1 room');
const LABEL_VIEW = utf8('thast-tally/1 view');
const LABEL_FRAME = utf8('thast-tally/1 frame');
const LABEL_AAD = utf8('thast-tally/1');

export async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

/**
 * The room a publisher token owns. Deriving the room from the token lets the
 * relay check a publisher without having stored anything about the room.
 */
export async function roomIdFor(publisherToken) {
  return (await sha256(concat(LABEL_ROOM, publisherToken))).slice(0, ROOM_ID_BYTES);
}

async function hkdf(secret, salt, info) {
  const key = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, 256);
  return new Uint8Array(bits);
}

/** What a viewer shows the relay. It does not open any frame. */
export function viewTokenFor(roomSecret, roomId) {
  return hkdf(roomSecret, roomId, LABEL_VIEW);
}

/** One key per publishing session, so a counter is a safe nonce. */
export function frameKeyBytes(roomSecret, roomId, epoch) {
  return hkdf(roomSecret, concat(roomId, epoch), LABEL_FRAME);
}

export async function frameKey(roomSecret, roomId, epoch) {
  const raw = await frameKeyBytes(roomSecret, roomId, epoch);
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

function nonceFor(header) {
  // Four zero bytes, then the header's big-endian sequence number.
  return concat(new Uint8Array(4), header.subarray(HEADER_BYTES - 8, HEADER_BYTES));
}

function parameters(roomId, header) {
  return { name: 'AES-GCM', iv: nonceFor(header), additionalData: concat(LABEL_AAD, roomId, header), tagLength: TAG_BYTES * 8 };
}

/** header || ciphertext || tag. */
export async function seal(key, roomId, header, plaintext) {
  const sealed = await crypto.subtle.encrypt(parameters(roomId, header), key, plaintext);
  return concat(header, new Uint8Array(sealed));
}

/** The plaintext, or null when the message does not authenticate. */
export async function open(key, roomId, message) {
  if (message.length < HEADER_BYTES + TAG_BYTES) return null;
  const header = message.subarray(0, HEADER_BYTES);
  try {
    return new Uint8Array(await crypto.subtle.decrypt(parameters(roomId, header), key, message.subarray(HEADER_BYTES)));
  } catch {
    return null;
  }
}
