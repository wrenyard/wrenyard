# Contributing to Wrenyard

Follow the [development guide](docs/development.md) to run Wrenyard locally.
Report vulnerabilities [privately](SECURITY.md). The [Code of Conduct](CODE_OF_CONDUCT.md)
applies to all contributions.

## Pull requests

- Keep each change focused. Explain the user-visible effect and how you
  verified it. Include screenshots for UI changes.
- Update the [docs](docs/README.md) when behavior changes.
- Use synthetic examples in tests, screenshots and documentation. Keep
  credentials, personal paths and private endpoints out of commits.

Run the checks from the repository root before opening a pull request.

```sh
pnpm lint
pnpm check
pnpm test
```

Use [Conventional Commits](https://www.conventionalcommits.org/) with the
app or package as the scope, for example `fix(web): preserve the selected channel`.
