/**
 * The Blacksmith API and the sandbox's agent can send a stopped sandbox under earlier names:
 * the states `pausing` and `paused`, and the error code `sandbox_paused`. The SDK reports
 * each under its current name, whichever one the server sent.
 */
const EARLIER_STATES: Record<string, string> = { pausing: "stopping", paused: "stopped" };
const EARLIER_CODES: Record<string, string> = { sandbox_paused: "sandbox_stopped" };

export function sandboxStateFromWire(status: string): string {
  return EARLIER_STATES[status] ?? status;
}

export function errorCodeFromWire(code: string): string {
  return EARLIER_CODES[code] ?? code;
}
