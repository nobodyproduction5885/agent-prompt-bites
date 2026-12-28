# Prompt Bites · Current scope

Expand compact prompt fragments using a versioned catalog and a command-line tool.

Node 24 or later is required. Compare the sample catalog with the expansion tests before adding a custom token.

## Validation boundaries

Start with the [source instructions](../README.md) and the [example or implementation](../catalogs/default.json). Compare the observed result with the expected behavior before relying on it.

Run `python scripts/check-public-source.py` with Python 3.10 or later for an offline link and inventory check. It does not install dependencies, start a service or validate application behavior.

## Test references

- [`test/accept-evidence.test.mjs`](../test/accept-evidence.test.mjs)
- [`test/catalog.test.ts`](../test/catalog.test.ts)
- [`test/cli.test.ts`](../test/cli.test.ts)

## Reporting results

Record the commit, operating system, tool versions, exact command and observed output. Distinguish source checks from interactive use, installation and release qualification. Mark checks that require unavailable inputs as unverified.
