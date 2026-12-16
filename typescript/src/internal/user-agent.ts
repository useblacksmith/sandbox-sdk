/** Equal to `version` in package.json; test/user-agent.test.ts fails when they differ. */
const SDK_VERSION = "0.1.0";

/** Sent on every request to the control plane and to the agent. */
export const USER_AGENT = `blacksmith-sandbox-typescript/${SDK_VERSION}`;
