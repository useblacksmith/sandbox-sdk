import { ApiError } from "../errors.js";

/**
 * The host's answer for a sandbox it no longer runs: `sandbox_failed`,
 * `sandbox_stopped` or `sandbox_deleted` from the socket the agent keeps
 * serving for a few minutes after the VM went. It speaks for the VM that
 * left, which is not necessarily the one the control plane routes to now, so
 * the control plane's record is the one to trust.
 */
export function isSandboxGone(error: unknown): error is ApiError {
  return (
    error instanceof ApiError &&
    error.source === "agent" &&
    (error.code === "sandbox_failed" ||
      error.code === "sandbox_stopped" ||
      error.code === "sandbox_deleted")
  );
}
