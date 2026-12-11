import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Blacksmith, ControlPlaneError, ImageBuildError } from "../src/index.js";
import type { ImageRecipe } from "../src/index.js";
import { FakeControlPlane } from "./fake-control-plane.js";

let cp: FakeControlPlane;
let bs: Blacksmith;

beforeAll(async () => {
  cp = await new FakeControlPlane().start();
  bs = new Blacksmith({ apiKey: cp.apiKey, baseUrl: cp.url });
});
afterAll(() => cp.stop());
beforeEach(() => {
  cp.machines.clear();
  cp.machineRuns.clear();
  cp.requests.length = 0;
  cp.machineRunExitCode = 0;
  cp.machineVersionError = null;
});

const recipe: ImageRecipe = {
  name: "web-ci",
  base: "ubuntu-24.04",
  architecture: "amd64",
  buildScript: "sudo apt-get install -y jq\n",
};
const routes = () => cp.requests.map((r) => `${r.method} ${r.path}`);

describe("images.run", () => {
  it("creates the image and starts its script with variables and secrets", async () => {
    const run = await bs.images.run({
      ...recipe,
      variables: { MODE: "ci" },
      secrets: { NPM_TOKEN: "npm_x" },
    });

    expect(run).toMatchObject({ image: "web-ci" });
    expect(run.id).toMatch(/^sbx-run-/);
    const started = cp.requests.find((r) => r.method === "POST" && r.path.endsWith("/runs"));
    expect(started?.body).toEqual({
      base: "ubuntu-24.04",
      architecture: "amd64",
      build_script: "sudo apt-get install -y jq\n",
      variables: [
        { key: "MODE", value: "ci", secret: false },
        { key: "NPM_TOKEN", value: "npm_x", secret: true },
      ],
    });
    expect((await bs.images.list()).map((i) => i.name)).toEqual(["web-ci"]);
  });

  it("runs an existing image without creating it again or publishing", async () => {
    await bs.images.run(recipe);
    cp.requests.length = 0;

    await bs.images.run({ ...recipe, buildScript: "true\n" });

    expect(routes().filter((r) => r.startsWith("POST"))).toEqual([
      expect.stringMatching(/^POST \/api\/v1\/machines\/[^/]+\/runs$/),
    ]);
    expect((await bs.images.get("web-ci")).version).toBeUndefined();
  });

  it("runs on the image a concurrent first run created", async () => {
    const runs = await Promise.all([bs.images.run(recipe), bs.images.run(recipe)]);

    expect(runs[0].imageId).toBe(runs[1].imageId);
    expect(routes().filter((r) => r === "POST /api/v1/machines")).toHaveLength(2);
  });
});

describe("ImageRun", () => {
  it("yields the run's output without trace markers, then its exit", async () => {
    const run = await bs.images.run(recipe);
    const text: string[] = [];
    const types: string[] = [];

    for await (const chunk of run.output()) {
      types.push(chunk.type);
      if (chunk.type === "stdout") text.push(new TextDecoder().decode(chunk.data));
      if (chunk.type === "exit") expect(chunk).toMatchObject({ state: "exited", exitCode: 0 });
    }

    expect(text.join("")).toBe("+ sudo apt-get install -y jq\nSetting up jq ✓\n");
    expect(types.at(-1)).toBe("exit");
  });

  it("wait resolves once the script exits 0", async () => {
    const run = await bs.images.run(recipe);

    expect(await run.wait()).toEqual({
      id: run.id,
      imageId: run.imageId,
      image: "web-ci",
      status: "succeeded",
    });
  });

  it("wait throws ImageBuildError with the exit code when the script fails", async () => {
    cp.machineRunExitCode = 2;
    const run = await bs.images.run(recipe);

    const error = await run.wait().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ImageBuildError);
    expect(error).toMatchObject({
      message: `run ${run.id} failed with exit code 2`,
      runId: run.id,
      failure: { reason: "exit_code", exitCode: 2 },
    });
  });
});

describe("images.publish", () => {
  it("publishes nothing when the script fails", async () => {
    cp.machineRunExitCode = 2;
    const run = await bs.images.run(recipe);

    const error = await bs.images.publish(run.id).catch((e: unknown) => e);

    expect(error).toMatchObject({ failure: { reason: "exit_code", exitCode: 2 } });
    expect(routes().some((r) => r.startsWith("POST") && r.endsWith("/versions"))).toBe(false);
  });

  it("publishes a run as the next version and resolves with a bootable ref", async () => {
    const first = await bs.images.run(recipe);
    expect(await bs.images.publish(first.id)).toEqual({ version: 1, ref: "bmi/web-ci:1" });

    const second = await bs.images.run({ ...recipe, buildScript: "true\n" });
    await bs.images.publish(second.id);

    expect(await bs.images.get("web-ci")).toMatchObject({
      version: 2,
      ref: "bmi/web-ci:2",
      buildScript: "true\n",
    });
  });

  it("throws ImageBuildError when the version fails to build", async () => {
    cp.machineVersionError = "disk full";
    const run = await bs.images.run(recipe);

    const error = await bs.images.publish(run.id).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ImageBuildError);
    expect(error).toMatchObject({
      message: "web-ci v1 failed to build: disk full",
      runId: run.id,
      failure: { reason: "build_failed", version: 1, error: "disk full" },
    });
  });
});

describe("images.get, list and delete", () => {
  it("finds an image by name or id, and deletes it", async () => {
    const run = await bs.images.run(recipe);

    expect((await bs.images.get("web-ci")).id).toBe(run.imageId);
    expect((await bs.images.get(run.imageId)).name).toBe("web-ci");

    await bs.images.delete("web-ci");

    expect(await bs.images.list()).toEqual([]);
  });

  it("reports a missing name as a 404", async () => {
    const error = await bs.images.get("nope").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ControlPlaneError);
    expect(error).toMatchObject({ status: 404, code: "not_found" });
  });
});
