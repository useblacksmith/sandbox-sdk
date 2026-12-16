<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/wordmark-white.svg" width="300">
    <source media="(prefers-color-scheme: light)" srcset="./.github/assets/wordmark-black.svg" width="300">
    <img alt="Blacksmith" src="./.github/assets/wordmark-black.svg" width="300">
  </picture>
</p>

Client libraries for [Blacksmith](https://blacksmith.sh) sandboxes: fast-booting
microVMs you drive over HTTP. Run commands, start long-lived processes and
stream their output, move files, expose ports, pause or resume, and start new
sandboxes from a snapshot.

Each language has its own top-level directory, with a README that covers
installation and the full API.

| Language   | Package                                                                  | Path                         |
| ---------- | ------------------------------------------------------------------------ | ---------------------------- |
| TypeScript | [`@useblacksmith/sdk`](https://www.npmjs.com/package/@useblacksmith/sdk) | [`typescript`](./typescript) |

## Contributing

File issues and feature requests for any SDK in the
[issue tracker](https://github.com/useblacksmith/sandbox-sdk/issues).

This repository is mirrored from Blacksmith's internal monorepo. Changes arrive
as `copybara/sandbox-sdk` pull requests that are reviewed and merged here, and
each one replaces every file, so a pull request opened here is ported to the
monorepo rather than merged.

Each package has its own CI workflow, which runs only when that package changes.

## License

[MIT](./LICENSE)
