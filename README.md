# Prompt Bites

**Developer tool** · Source under review

Expand compact prompt fragments using a versioned catalog and a command-line tool.

[Current scope](docs/STATUS.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

## Try a small example

Start with [`catalogs/default.json`](catalogs/default.json).

Find the token `~cf` and compare it with the expansion for `connector-first`. Check an unknown token separately. See the [catalog guide](docs/CATALOG-FORMAT.md).

The [read-only handoff example](examples/read-only-handoff.ts) checks the supplied catalog and commit ID, then records what a caller reports. It does not run commands or independently verify the caller’s observations.

## Scope and data

Node 24 or later is required. Compare the sample catalog with the expansion tests before adding a custom token.

Use fictional inputs in a separate workspace. Keep credentials, personal data, exports and backups outside the checkout.

## Check the source

Use Node 24.18 or a compatible later 24.x release and npm. See [package scripts](package.json) for the available checks. Start in a clean checkout at the repository root.

```sh
npm ci --ignore-scripts
npm run build
```

These checks cover selected components. See [validation boundaries](docs/STATUS.md) before using the results to assess a release.

## License

[Source-available evaluation](LICENSE) applies to the original project material. Third-party components retain their own terms.
