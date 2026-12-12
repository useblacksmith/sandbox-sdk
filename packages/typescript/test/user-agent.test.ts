import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as z from "zod";
import { HttpControlPlaneClient, SandboxClient } from "../src/internal/index.js";
import { FakeAgent } from "./fake-agent.js";
import { FakeControlPlane } from "./fake-control-plane.js";

const TOKEN = "valid-token";
const manifest = readFileSync(new URL("../package.json", import.meta.url), "utf8");
const { version } = z.object({ version: z.string() }).parse(JSON.parse(manifest));
const expected = `blacksmith-sandbox-typescript/${version}`;

let cp: FakeControlPlane;
let agent: FakeAgent;

beforeAll(async () => {
  cp = await new FakeControlPlane().start();
  agent = await new FakeAgent().start();
  agent.validTokens.add(TOKEN);
});
afterAll(async () => {
  await cp.stop();
  await agent.stop();
});

describe("User-Agent", () => {
  it("names the SDK and the package.json version to the control plane", async () => {
    await new HttpControlPlaneClient({ apiKey: cp.apiKey, baseUrl: cp.url }).list();
    expect(cp.requests.at(-1)?.userAgent).toBe(expected);
  });

  it("names the SDK and the package.json version to the agent", async () => {
    await new SandboxClient({ baseUrl: agent.url, token: TOKEN }).listProcesses();
    expect(agent.requests.at(-1)?.userAgent).toBe(expected);
  });

  it("reaches a caller's fetch", async () => {
    const seen: (string | null)[] = [];
    const recording: typeof fetch = (input, init) => {
      seen.push(new Headers(init?.headers).get("user-agent"));
      return fetch(input, init);
    };
    await new HttpControlPlaneClient({
      apiKey: cp.apiKey,
      baseUrl: cp.url,
      fetch: recording,
    }).list();
    await new SandboxClient({ baseUrl: agent.url, token: TOKEN, fetch: recording }).listProcesses();
    expect(seen).toEqual([expected, expected]);
  });
});
