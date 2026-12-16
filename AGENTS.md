## Choosing `workload`, `tenant` and `labels`

Every `sandboxes.create` call takes three fields that describe the sandbox.

| Field      | Required | What it names                                  | Distinct values                 | Example                                          |
| ---------- | -------- | ---------------------------------------------- | ------------------------------- | ------------------------------------------------ |
| `workload` | yes      | What the sandbox runs                          | One per distinct workload shape | `playwright-e2e-chromium`, `pandas-csv-analysis` |
| `tenant`   | no       | Whose work it is                               | One per customer or team        | `acme`, `cus_Nf3x9`                              |
| `labels`   | no       | What differs between sandboxes of one workload | Unbounded                       | `repo=acme/storefront`, `run=8841`               |

### `workload`

Usage is reported per workload, so its value is how the account owner sees
what each kind of work costs.

- Name the tool and the job it does: `playwright-e2e-chromium`,
  `go-integration-tests-postgres`, `coding-agent-pr-review`,
  `headless-chromium-pdf-render`. A name like `tests`, `agent` or `job` lumps
  together work that costs very different amounts.
- Keep the set as large as the number of distinct workload shapes the codebase
  has. Before adding a value, search for existing `workload:` values: reuse one
  when the sandbox runs the same thing, and add one when it runs something
  different.
- Write it as a string literal or a constant. Higher cardinality identifiers
  such as a session id, branch or timestamp go in `labels`.
- Lowercase letters, digits, `.`, `_` and `-`, starting with a letter or digit,
  at most 1024 characters.

### `tenant`

Set it only when the code runs sandboxes on behalf of the account's own
customers or teams; leave it out when every sandbox is the account's own.

- Use the stable id the codebase already has for that customer, and always send
  it in the same form. Case matters: `Acme` and `acme` are two tenants.
- Letters, digits, `.`, `_` and `-`, starting with a letter or digit, at most
  1024 characters. An email address, URL or `org:123` is rejected, so send an
  id instead of sanitizing one of those.
- Never pass an empty string. Omit the field.

### `labels`

Labels carry what differs between sandboxes of one workload, and
`sandboxes.list({ label })` finds the sandboxes carrying exactly that label.

- Write each one as `key=value`: what the work runs against
  (`repo=acme/storefront`, `suite=checkout`, `shard=3of8`) and ids you use to
  lookup sandboxes (`run=8841`, `session=42`).
- At most 64 labels per sandbox, each 1 to 128 characters of letters, digits,
  `_`, `.`, `:`, `/`, `=` and `-`, with no duplicates.
- Labels are set at `create` and cannot be changed afterwards.
- A label is visible to anyone who can list the account's sandboxes. Do not put
  secrets or personal data in one.

```ts
const sandbox = await bs.sandboxes.create({
  image: "ubuntu24",
  workload: "playwright-e2e-chromium",
  tenant: customer.id,
  labels: [
    `repo=${repository.fullName}`,
    `suite=${suite.name}`,
    `shard=${shard.index}of${shard.total}`,
    `run=${run.id}`,
  ],
});

await bs.sandboxes.list({ label: `run=${run.id}` }); // every shard of that run
```

`create` throws a `TypeError` for an invalid `workload` or `tenant` before any
request is sent. Fix the value; do not catch the error and retry with a
fallback.

## Customer privacy before publication

Every contributor and agent must anonymize private customer context before creating or updating public PR titles, bodies, comments and reviews; branch names and commit messages; or committed code, tests, fixtures and documentation. Never copy private customer data from support threads, incident investigations, logs or connected sources into this repository.

Remove customer names; organization, repository, domain, tenant and account identifiers; identifying keys, paths and log excerpts; and private customer job, support or incident links. Credentials, known tokens and secrets are private. Use neutral wording, synthetic data and minimal reproducible examples.

Check screenshot and recording pixels, captions and filenames before publishing. Use synthetic reproductions or keep identifying evidence private. Publishing first and scrubbing later is unacceptable.

Preserve this repository's public identity, dependencies and intentionally public attributions, including public authors and third-party software. Do not add a real customer-name blacklist.

If you find an existing inadvertent disclosure, stop propagating it and flag it privately for authorized cleanup. Do not delete content or rewrite history without approval.
