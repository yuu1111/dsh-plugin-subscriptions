/**
 * Payload carried no usable provider id — an RPC client bug, not a server failure.
 */
export class BadRequest extends Error {}

/**
 * A provider the endpoint does not serve: usage statistics for Copilot.
 */
export class Unsupported extends Error {}
