// The numbers of relay protocol version 1, in one place for the Worker, the
// reference implementation and the tests. The authority is
// docs/THAST-TALLY-RELAY-SPEC.md; a change here is a change there.

export const VERSION = 1;

/** Message types, the second byte of every binary message. */
export const TYPE_STATE = 0x01;
export const TYPE_NAMES = 0x02;
export const TYPE_CHALLENGE = 0x10;

export const ROOM_ID_BYTES = 16;
export const SECRET_BYTES = 32;
export const EPOCH_BYTES = 16;
export const NONCE_BYTES = 16;
/** version, type, epoch, sequence number. */
export const HEADER_BYTES = 2 + EPOCH_BYTES + 8;
export const TAG_BYTES = 16;
/** version, type, flags, nonce. */
export const CHALLENGE_BYTES = 3 + NONCE_BYTES;
export const CHALLENGE_WANTS_NAMES = 0x01;

export const MAX_INPUT = 80;
export const MAX_ECHOES = 32;
export const SHORT_NAME_BYTES = 32;
export const LONG_NAME_BYTES = 64;
/** The largest sealed message a publisher may send. */
export const MAX_FRAME_BYTES = 8192;
/** An age of this value means "never confirmed, or too old to say". */
export const AGE_UNKNOWN = 0xffff;

export const FLAG_LINK = 0x01;
export const FLAG_DEMO = 0x02;
export const FLAG_PER_INPUT = 0x04;

export const LAMP_RED = 0x01;
export const LAMP_GREEN = 0x02;
export const LAMP_YELLOW = 0x04;

// The delay guard (specification, section "The delay guard").
export const FRESHNESS_MS = 3000;
/** Covers millisecond quantisation on both clocks. */
export const GUARD_MARGIN_MS = 5;
/** The assumed worst relative rate error of two devices' monotonic clocks. */
export const DRIFT_PPM = 200;
export const ANCHOR_LIFETIME_MS = 120_000;
/** An echo of a challenge older than this is too loose to be worth keeping. */
export const CHALLENGE_LIFETIME_MS = 30_000;
export const MAX_OUTSTANDING_CHALLENGES = 8;
export const CHALLENGE_INTERVAL_MS = 30_000;
export const CHALLENGE_RETRY_MS = Object.freeze([1000, 2000, 4000, 8000, 10_000]);
/** Above this bound on transit, a viewer asks for a better anchor. */
export const LOOSE_TRANSIT_MS = 1500;

export const HEARTBEAT_MS = 1000;

// WebSocket close codes the relay uses.
export const CLOSE_BAD_MESSAGE = 4400;
export const CLOSE_WRONG_CODE = 4403;
export const CLOSE_PUBLISHER_REPLACED = 4409;
export const CLOSE_CODE_REPLACED = 4410;
export const CLOSE_TOO_MANY_MESSAGES = 4429;
