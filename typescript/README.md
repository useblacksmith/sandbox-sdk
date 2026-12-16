# @useblacksmith/sandbox

TypeScript SDK for Blacksmith sandboxes: create a VM, run commands, move files,
stream process output, expose ports on public hostnames, pause/resume/delete.
Node >= 20, ESM.

## Install

```sh
npm install @useblacksmith/sandbox
```

## Quickstart

```ts
import { Blacksmith } from "@useblacksmith/sandbox";

const bs = new Blacksmith(); // reads BLACKSMITH_API_KEY; or new Blacksmith({ apiKey })
const sandbox = await bs.sandboxes.create({
  image: "ubuntu24",
  workload: "sdk-quickstart",
  labels: ["sdk=typescript"],
});

const { exitCode, timedOut, stdout } = await sandbox.exec({ cmd: ["uname", "-a"] });
console.log(timedOut ? "timed out" : exitCode, stdout);

await sandbox.writeFile(
  "/work/build.sh",
  "#!/bin/sh\nfor i in 1 2 3; do echo step $i; sleep 1; done\n",
  {
    mode: 0o755,
    mkdirParents: true,
  },
);

const build = await sandbox.startProcess({ cmd: ["/work/build.sh"], cwd: "/work" });
for await (const chunk of sandbox.streamOutput(build.id, { follow: true })) {
  if (chunk.type === "stdout") process.stdout.write(chunk.data);
  if (chunk.type === "exit") console.log("exit", chunk.exitCode);
}

await sandbox.delete();
```

`bs.sandboxes.connect(id)` returns a handle on an existing sandbox;
`bs.sandboxes.get(id)`, `list()` and `delete(id)` read and delete records
without one. Create one `Blacksmith` and reuse it.

`list()` is newest first. Loop over it to read every record: the next page is
requested only when the loop reaches it, so breaking out early costs no more
requests.

```ts
for await (const record of bs.sandboxes.list({ state: "running" })) {
  console.log(record.id);
}
```

Awaiting it gives the first page instead, to step through pages by hand. A page
holds 50 records unless `limit` asks for another size, up to 200.

```ts
let page = await bs.sandboxes.list({ limit: 100 });
console.log(page.items.length);
while (page.hasNextPage()) page = await page.getNextPage();
```

Both read the same first request, so awaiting a list and then looping over it
does not fetch the first page twice. To carry on in another process, pass a
page's `nextCursor` as `cursor`. `bs.snapshots.list()` pages the same way.

## Workload and tenant

`create` requires `workload`: what this sandbox runs, such as
`playwright-e2e-chromium`, `pandas-csv-analysis` or `coding-agent-pr-review`.
Name the tool and the job it does: `tests` or `agent` lumps together work that
costs very different amounts. Blacksmith reports usage per workload, so a
clear, stable name lets you see what each kind of work costs. Keep the set as
large as the number of distinct workload shapes you have. Higher cardinality
identifiers can be added in `labels`.

`tenant` is optional: whose work this is, when you run sandboxes on behalf of
your own customers or teams, such as `acme`. Use a stable id or name, and
always send it in the same form. Leave it out when every sandbox is your own.

```ts
await bs.sandboxes.create({
  image: "ubuntu24",
  workload: "pandas-csv-analysis",
  tenant: "acme",
  labels: ["runtime=python3.12", "input-size=100mb-1gb"],
});
```

Both are letters, digits, `.`, `_` and `-`, start with a letter or digit, and
are at most 1024 characters; `workload` is lowercase only. `create` throws
a `TypeError` for a value that breaks these rules before any request is sent. The record returns
them as `workload` and `tenant`. Anything that differs between
sandboxes of one workload belongs in `labels`, written as `key=value`: what the
work runs against (`repo=acme/storefront`, `suite=checkout`) and ids you use to
lookup sandboxes (`run=8841`).

```ts
const sandbox = await bs.sandboxes.create({
  image: "ubuntu24",
  workload: "playwright-e2e-chromium",
  labels: ["repo=acme/storefront", "suite=checkout", "shard=3of8", "run=8841"],
});
(await bs.sandboxes.get(sandbox.id)).labels; // the same four labels
await bs.sandboxes.list({ label: "run=8841" }); // every shard of that run
```

Records from `get`, `list` and `delete` return them as `labels`, an empty array
when the sandbox has none. A record's `image` is a value `create` takes to boot the same image again, and
`imageVersion` names the one version of it the sandbox booted. A record also has `vcpu`, `idleTimeoutSeconds`,
`idleDeleteTimeoutSeconds`, `expiresAt`, `lastActivityAt` and `stateChangedAt`,
each absent when the sandbox has no value for it.

## Lifetime

Three create options bound how long a sandbox lives. All are off by default, so
a sandbox created without them runs until you delete it.

- `idleTimeoutSeconds` (60 to 90000): pause the sandbox after this long with
  no request to it and no process output. Pausing keeps the boot disk and does
  not delete the sandbox; `resume()` brings it back. The upper bound is the 25
  hours of continuous running after which a sandbox is paused whether or not it
  is idle; `create` rejects a longer timeout with an `invalid_argument` error.
- `ttlSeconds` (60 to 2592000): delete the sandbox this long after creation,
  whatever its state. Activity and resume do not extend it.
- `idleDeleteTimeoutSeconds` (3600 to 2592000): delete the sandbox once it is
  paused or failed and this long has passed since its last activity. It never
  deletes a running sandbox, so pair it with `idleTimeoutSeconds`.

```ts
await bs.sandboxes.create({
  image: "ubuntu24",
  workload: "coding-agent-interactive-session",
  labels: ["repo=acme/api", "lang=go"],
  idleTimeoutSeconds: 15 * 60,
  idleDeleteTimeoutSeconds: 24 * 60 * 60,
  ttlSeconds: 7 * 24 * 60 * 60,
});
```

## Exposed ports

`exposePort(port)` gives a guest TCP port a public HTTPS hostname,
`port-<port>-<rand>-<sandbox_id>.<sandbox-domain>`, that forwards HTTP/1.1,
WebSocket upgrades and streaming responses to the port inside the VM. The process must listen on `0.0.0.0` (or
`[::]`), not just loopback. Traffic on the hostname is **unauthenticated**: the
8-letter `rand` in the hostname is the only secret, so treat `url` like a
capability.

```ts
await sandbox.startProcess({ shell: "python3 -m http.server 8080 --bind 0.0.0.0" });
const exposure = await sandbox.exposePort(8080);
console.log(exposure.url);

for (const p of await sandbox.listPorts()) console.log(p.port, p.hostname);
await sandbox.unexposePort(8080);
```

`exposePort` is idempotent: a later call for the same port returns the same
`hostname` and `createdAt`. Nothing checks that
the port is listening; the hostname answers 502 until it is. Port 8378 is
reserved and cannot be exposed (`invalid_argument`), and a sandbox has at most
32 exposures (`conflict`); `unexposePort` on a port that is not exposed is
`not_found`. Exposures are recorded on the sandbox's boot disk, so they survive
pause/resume with the same hostname and disappear with the sandbox.

## Image snapshots

`create` takes `image`: a catalog image name, a machine image (`bmi/<name>`)
or a sandbox image snapshot id (`snap-…`). A snapshot is a paused sandbox's boot disk, kept for a bounded
time (7 days by default) so new sandboxes can start from it. The source must be
`paused`, and a sandbox created from a snapshot cannot itself be snapshotted.

```ts
await sandbox.pause(); // resolves once the boot disk is kept
const snapshot = await bs.snapshots.create({ sandboxId: sandbox.id, ttlSeconds: 86_400 });

const child = await bs.sandboxes.create({
  image: snapshot.id,
  workload: "agent-eval-swe-bench",
  labels: ["suite=verified", "repo=django/django"],
});

await bs.snapshots.list({ state: "ready" });
await bs.snapshots.delete(snapshot.id);
```

A snapshot lives in the source sandbox's region; children are created there
too. After `expiresAt` the snapshot can no longer be used and is deleted.

A snapshot depends on its source sandbox. Once the source is deleted and no
sandbox created from the snapshot is left, the snapshot is deleted before
`expiresAt`, and a `create` from it fails with `invalid_state`. Keep the source
sandbox paused for as long as you need the snapshot.

## Machine images

A machine image is an Ubuntu base plus a build script, built once and booted by
any number of sandboxes. `bs.images` works like `blacksmith image`: `run`
starts a recipe's script in a fresh sandbox (creating the image the first
time) and returns the run; `publish` makes a run that succeeded the image's
next version without running the script again, and resolves, once sandboxes can
boot it, with what to pass as `image`.

```ts
const run = await bs.images.run({
  name: "storefront-preview",
  base: "ubuntu-24.04",
  arch: "amd64",
  buildScript: "sudo apt-get install -y jq\n",
  variables: { NODE_VERSION: "22" },
  secrets: { NPM_TOKEN: process.env.NPM_TOKEN! },
});
await run.wait(); // throws ImageBuildError unless the script exits 0
const image = await bs.images.publish(run.id);

const sandbox = await bs.sandboxes.create({
  image,
  workload: "nextjs-preview-server",
  labels: ["repo=acme/storefront", "pr=1287"],
});
```

`run.output()` yields the script's output as `sandbox.streamOutput` yields a
process's, ending with its `exit` chunk. `publish` waits for the run itself,
so `wait` and `output` are optional.

These calls wait as long as the script or build takes. Pass `timeoutMs` to stop
waiting sooner, e.g. `run.wait({ timeoutMs: 600_000 })`; the run carries on.

To wait longer after a timeout or a network failure, make the same call again:

- `run.wait`, `run.output` and `images.publish` pick up where the run or build
  is. Publishing a run that is already published waits on the version that
  publish created; it does not build another.
- `images.run` starts another run unless it is passed an `idempotencyKey`.
  Generate one before the first attempt and pass it on every retry; the retry
  returns the run the first attempt started. The same key with a different
  recipe throws an `ApiError` with code `idempotency_key_reused`.

```ts
const idempotencyKey = crypto.randomUUID();
const run = await bs.images.run(recipe, { idempotencyKey, timeoutMs: 120_000 });
```

A run that does not exit 0, or a version that fails to build, throws
`ImageBuildError` from `wait` and `publish`. Its `runId` names the run whose
output is the build log, and `failure` says what happened:

```ts
try {
  await run.wait();
} catch (error) {
  if (!(error instanceof ImageBuildError)) throw error;
  switch (error.failure.reason) {
    case "exit_code": // error.failure.exitCode
    case "timed_out":
    case "lost": // the run's sandbox went away
    case "stopped":
    case "build_failed": // from publish: error.failure.version, error.failure.error
    case "replaced": // from publish: another publish took error.failure.version, so this build's outcome is unknown
  }
}
```

`variables` and `secrets` reach only the build script; secret values are
stored encrypted on the image and masked in its output. `get(idOrName)`,
`list()` and `delete(idOrName)` read and delete images. The API key must have
been created by a user, and machine images must be enabled for the org.

## How it works

A sandbox has two HTTP surfaces and `Blacksmith` talks to both for you:

- **Blacksmith API**: creates, lists, pauses, resumes and deletes sandboxes and
  mints short-lived agent tokens. Authenticated with your **org API key**.
- **Agent**: the sandbox's own API at
  `https://<sandbox_id>.<sandbox-domain>/v1`. Runs commands and processes,
  reads and writes files, streams output. Authenticated with a **per-sandbox
  token** minted by the Blacksmith API. The org API key is never sent to the
  agent.

A `Sandbox` handle sends lifecycle calls (`pause`, `resume`, `delete`) to the
API and everything else straight to the agent.

## Token lifecycle

Agent tokens expire (~1h). A `Sandbox` refreshes its token at ~80% of the
token's lifetime, and on a `401 token_expired` it refreshes once and retries
the request; it never loops. A long-lived `Sandbox` keeps working across token
expiry without any caller involvement.

`create` receives the sandbox's first token in the same response, so a create
fan-out costs one Blacksmith API call per sandbox. Only refreshes mint a token,
which is capped at 30 mints per minute per sandbox and 600 per organization.

Every `Sandbox` from the same `Blacksmith` instance shares one token
per sandbox: `connect` reuses the last token minted (or returned by create) for
that id until ~80% of its lifetime, and concurrent mints for one id share a
request. A 429 makes that sandbox's mints fail with the same `ApiError`
until its `Retry-After` passes, without asking the Blacksmith API again. Nothing
is retried for you.

A shared token request carries the `timeoutMs` of the call that started it. A
`connect` passes its own; any other call passes its own or the client's,
whichever is longer, so a call with a short `timeoutMs` stops each wait for the
token at that time without cutting the request for the others; a retry inside
the call waits again. A call that joins a request
fails when that request times out, even if it asked for longer: a `connect` with
60s that joins one started by a `connect` with 5s can fail after 5s. Retry the
call; a failed `connect` does not stop or delete the sandbox.

## Errors

Every error the SDK throws extends `BlacksmithError`.

| Class | Meaning |
| --- | --- |
| `ApiError` | A server answered with an error. Branch on `code`; see [Error codes](#error-codes). `status`, `details`, `requestId` and `source` (`agent` or `control_plane`) are informational. |
| `TransportError` | The network failed one request before a full response arrived: DNS failure, TLS EOF, `ECONNRESET`, a stream cut mid-body. Never a timeout. Carries `method`, `url`, `attempts` and the `cause`. |
| `TimeoutError` | A `timeoutMs` ran out: the call's, the client's, or a stream's `idleTimeoutMs`. Carries `timeoutMs`. Its `name` is `"TimeoutError"`, the name runtimes give their own timeouts. |
| `ImageBuildError` | An image's build script, or the build of the image from it, failed. See [Machine images](#machine-images). |
| `SandboxError` | A sandbox call failed in a way no class above names. Thrown as itself when the API or the sandbox sends a response this SDK version cannot read. |
| `SandboxNotRunningError` | A `SandboxError`: the Blacksmith API says the sandbox is not `running` (`state` tells you what it is, e.g. `paused`). |

What to do with the two that carry no answer from a server:

- **`TransportError`**: the request may or may not have reached the server. Retry the same
  call, with the same `processId` or `idempotencyKey` where the call takes one.
- **`TimeoutError`**: you stopped waiting. A `pause`, `resume`, `create` or image build carries
  on, and a request that timed out may have reached the server. Retry the same way if you want
  to wait longer; `images.run` returns the same run only when passed an `idempotencyKey`.

### Error codes

`ApiError.code` means the same thing whichever server answered. A newer server
can send a code this SDK version does not list, so treat an unknown one like
its `status`.

| Code | Status | Meaning |
| --- | --- | --- |
| `unauthorized` | 401 | The API key is missing, wrong, or not an organization API key. |
| `token_expired` | 401 | The sandbox token expired; the SDK mints a new one and retries once. |
| `forbidden` | 403 | The key lacks the `sandbox` ability, or sandboxes are not enabled for the organization. |
| `not_found` | 404 | No such sandbox, snapshot, image, file or process. |
| `invalid_argument` | 400, 413, 422 | The request is malformed or too large; `details` names the fields. |
| `unknown_image` | 422 | The image is not in the catalog. |
| `idempotency_key_reused` | 422 | The same `Idempotency-Key` was sent with a different body. |
| `invalid_state` | 409 | The sandbox is in the wrong state for pause, resume or connect; `sandboxState` says which. |
| `conflict` | 409 | A process with that id exists with a different spec, or has already exited. |
| `sandbox_paused`, `sandbox_failed` | 409 | The sandbox is paused or failed, so its agent refuses the call. |
| `sandbox_deleted` | 410 | The sandbox was deleted. |
| `image_not_available_in_region` | 409 | The image has no copy in the requested region yet. |
| `payment_required` | 402 | The organization has an unpaid balance. |
| `concurrency_limit` | 429 | An organization sandbox limit is used up; see [Limits](#limits). |
| `quota_exceeded` | 429 | The organization's snapshot quota is used up. |
| `rate_limited` | 429 | Too many requests to that route; `retryAfterMs` says when to try again. The SDK does not retry it for you. |
| `timeout` | 408, 504 | The agent did not finish the call in time. |
| `unavailable` | 502, 503 | No capacity, or the sandbox or a dependency could not be reached. `retryAfterMs` is set when the response carries `Retry-After`, as the agent's 503s do. `details.reason`, when present, is for logs: its values can change in any release, so branch on `code`. |
| `insufficient_storage` | 507 | The sandbox's disk is full. |
| `internal` | 500 | A server bug. |

### Limits

A create or resume refused with a 429 `concurrency_limit` left nothing behind.
`concurrencyLimit(err)` parses its `details` into `scope`, `limit`, `inUse`
and `requested`, and returns `undefined` for any other error:

| `scope`         | Counts                                                                     | Per region | Paused sandboxes count | `limit` / `inUse` | `requested`              |
| --------------- | -------------------------------------------------------------------------- | ---------- | ---------------------- | ----------------- | ------------------------ |
| `sandbox_vcpus` | vCPUs of the organization's sandboxes that hold a VM                       | no         | no                     | numbers           | the sandbox's vCPUs      |
| `sandboxes`     | the organization's sandboxes that are not deleted or failed; not snapshots | no         | yes                    | numbers           | 1                        |
| `org_vcpus`     | the organization's vCPU budget, shared with its CI runners                 | yes        | no                     | `null`            | the sandbox's vCPUs      |

`org_vcpus` also carries `region`, the region whose budget is used up. For
`sandbox_vcpus`, pause or delete a sandbox; for `sandboxes`,
delete one (pausing does not free it); for `org_vcpus`, wait for CI jobs or
sandboxes to finish.

Snapshots are limited separately: an organization holds at most 25 snapshots
that are being created or ready, and `snapshots.create` past that is a 429
`quota_exceeded`, which has no `details`. Delete a snapshot or let one expire.

```ts
try {
  await bs.sandboxes.create({
    image: "ubuntu24",
    workload: "headless-chromium-pdf-render",
    labels: ["template=invoice"],
  });
} catch (err) {
  const limit = concurrencyLimit(err);
  if (limit?.scope === "sandboxes") {
    console.log(`${limit.inUse} of ${limit.limit} sandboxes exist; delete one`);
  }
}
```

### Retries

The SDK retries agent transport errors with bounded backoff for calls that are
safe to repeat: `exec`, `startProcess`, `getProcess`, `listProcesses`,
`killProcess`, `streamOutput`, `exposePort`, `listPorts`, `unexposePort`,
`readFile`, `readFileStream`, `health`, and `writeFile` when the body can be
replayed (`Uint8Array` or `string`, not a `ReadableStream`). A repeated
`killProcess` or `unexposePort` that finds the resource already gone counts as
success.

`exec` picks a process id (`exec-<uuid>`) before the first attempt, so a start
whose reply was lost is replayed under the same id and the command still runs
once; the output stream resumes from the last byte offsets after a cut. `exec`
removes the process once the call has its answer, or when the call's deadline
or your `signal` cuts the command short; that cleanup is bounded to 5s in
total, retries included.

`startProcess` works the same way: the SDK picks the id (`proc-<uuid>`) before
the first attempt and returns it as `Process.id`, so its own retries start the
command once. A second `startProcess` call starts a second process; keep the
returned id, or find the process again with `listProcesses()`.

To retry a call yourself without running the command twice, pass `processId`
and reuse it on the retry. A `startProcess` with the id of a process that
already exists returns that process when the spec is the same and fails with
`conflict` when it differs. An `exec` that fails with `TransportError`
under an id you chose leaves its process in place, so the retry attaches to it
and returns its result; `durationMs` then covers the command from its start.
An `exec` that fails with `TimeoutError` at its own deadline has stopped the
process, so a retry after it runs the command again. When one of its requests
timed out before that deadline, the process is left in place like after a
`TransportError`; both are a `TimeoutError`, and a retry under the same id is
safe after either.

```ts
const processId = `build-${commit}`;
const run = () => sandbox.exec({ shell: "make build" }, { processId });
const result = await run().catch((err) => {
  if (err instanceof TransportError) return run();
  throw err;
});
```

`Sandbox` adds the "which side am I talking to" re-check on top: after a
request that got no response (a `TransportError`, or a `TimeoutError` on one request) it asks the API for the sandbox's state; if the sandbox is not `running` you get
`SandboxNotRunningError`, otherwise the call is retried once (and
`streamOutput` resumes from the last delivered byte offsets; `exec` keeps its
process id). `connect` on a `paused` sandbox returns without
waiting for the agent; call `resume()` before using it. `pause()` resolves once
the sandbox is `paused` and `resume()` once it is `running` and answers; each
takes `{ timeoutMs, signal }`, where `timeoutMs` bounds the whole wait (the
client's `timeoutMs` by default, 30s without one) and `signal` stops the wait without undoing the pause or resume already
requested. The last state read
starts at `timeoutMs`, so a call settles up to one request after it and returns
the target state if that read reports it. `create`/`connect` on a
`deleting`, `deleted` or `failed` sandbox throws `SandboxNotRunningError` right
away instead of waiting for an agent that will never answer.

`requestPause()` and `requestResume()` ask for the same change without the
wait: each resolves once the API accepts it, usually with the record still
`pausing` or `resuming`. Use them when something else will watch the state.

## Retrying a create

Cancelling a `create`, or letting it time out, stops the SDK waiting for the
response. The API may already have accepted the request and started the sandbox,
and without a response the SDK has no id to delete it with. A second `create`
then leaves two sandboxes running, and only the second is known to the caller.

- Generate an `idempotencyKey` before the first attempt and pass the same one on
  every retry. The API returns the sandbox the first attempt made instead of a
  new one.
- Retry only if you still need the sandbox, and pass the retry the same `signal`.
- Set `ttlSeconds` so a sandbox nobody holds does not keep running.

```ts
const idempotencyKey = crypto.randomUUID();
const options = {
  image: "ubuntu24",
  workload: "go-integration-tests-postgres",
  labels: ["repo=acme/api", "pkg=internal/billing"],
  idempotencyKey,
};

let sandbox: Sandbox;
try {
  sandbox = await bs.sandboxes.create(options, { signal });
} catch {
  // Cancelled: the caller no longer wants the sandbox, so do not ask again.
  signal.throwIfAborted();
  // Same key and same body: at most one sandbox exists after both calls.
  sandbox = await bs.sandboxes.create(options, { signal });
}
```

A keyed create is never deleted by the SDK when it fails, because another caller
may hold the sandbox. If you cancel a create and no longer need the sandbox,
find it with `sandboxes.list()` and delete it.

## Timeouts

Every call takes `{ signal, timeoutMs }` as its last argument. `timeoutMs`
(`0` disables it) is a deadline on the whole request; it defaults to the
`timeoutMs` given to `new Blacksmith({ timeoutMs })`, or 30s without one (a
client `timeoutMs` under 10s logs a warning). A `list`
applies it, and the `signal`, to each page it requests. For `create`, `connect`,
`pause` and `resume` it bounds the whole call, the wait for the sandbox
included. A sandbox that `create` made but could not reach in time is deleted,
unless the create passed an `idempotencyKey`; the call waits up to 5s more for
that delete before it rejects. When the create request itself
gets no response, the error says a sandbox may exist, since there is no id to
delete; see [Retrying a create](#retrying-a-create). The image build calls
(`images.run`, `images.publish`, `run.wait`, `run.output`) wait on a script or
a build of any length, so their `timeoutMs` has no default: pass one to bound
the whole call, which then throws a `TimeoutError` while the run or build
carries on. Without one only their requests are bounded, each by the client's
`timeoutMs`, and the request that boots the run's or build's sandbox by 120s or
the client's `timeoutMs` if that is longer.
A call to the sandbox applies
its `timeoutMs` and `signal` to the requests it makes on the way too: a new
token when the current one is due, and the read of the sandbox's state after a
failed request. `exec` bounds each of its requests by the client's `timeoutMs`
and the whole call by the process's `timeoutSeconds` plus that; pass `timeoutMs`
to `exec` to bound the whole call by it, and each of its requests by it in
place of the client's. For `streamOutput` / `readFileStream` `timeoutMs` only covers
time-to-headers. Once a
stream is open it stays open until the agent ends it or the caller's `signal`
fires; pass `idleTimeoutMs` to fail the stream with `TimeoutError` when a read waits that long for the next
bytes. The timer only runs while the SDK is waiting on the network, so a slow
consumer is never counted as idle, and `Sandbox.streamOutput` does not resume a
stream that hit it. Stream requests are sent with `timeout: false` in the fetch
init so Bun's own 5-minute socket idle timeout cannot cut a quiet
`follow: true` stream; Node ignores the option and cuts a response that sends
no bytes for 300s. `exec` resumes its output stream from the last offsets each
time that happens, however often, until its own deadline; a `streamOutput`
caller on Node resumes the same way or passes a `fetch` without that timeout.

```ts
for await (const chunk of sandbox.streamOutput("build", { follow: true, idleTimeoutMs: 600_000 })) {
  // throws TimeoutError if the process prints nothing for 10 minutes
}
```
