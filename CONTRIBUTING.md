# Contributing

The project is at an early stage, so please open an issue before you start a large change.

By contributing, you agree that your contribution is released under the [MIT License](LICENSE).

## Set up

You need the Go version in [go.mod](go.mod) or newer, and
[golangci-lint](https://golangci-lint.run) v2.15.0. After cloning, turn on the commit check once:

```bash
git config core.hooksPath .githooks
```

Build the embedded browser bundle before running tests or the server:

```bash
go run ./cmd/webbuild
```

Before you open a pull request, these must pass:

```bash
gofmt -l .
go vet ./...
go test -race ./...
go test -count=1 ./web/webtest
golangci-lint run ./...
scripts/typecheck.sh
scripts/check-public-tree.sh
```

`go test -count=1 ./web/webtest` runs the browser suite in headless Chrome (it skips when Chrome is
not installed). `scripts/typecheck.sh` type-checks the TypeScript browser code without Node.

## Work without the iPhone app

The LedgerNode iPhone app is not open source, but you do not need it to work on Website.
`internal/cmd/phonesim` is a command-line stand-in for the phone, and the browser suite above already
uses the same simulator. To use the site by hand with an invented ledger, start a local server:

```bash
mkdir -p .devdata
go run ./cmd/webbuild
go run ./cmd/lnweb serve --data-dir .devdata
```

Then, in a second shell:

1. Open the setup address that the server printed, in a browser that supports passkeys with the PRF
   extension. Copy the text under the code and claim the server with it:

   ```bash
   go run ./internal/cmd/phonesim claim --state .devdata/phone.json '<setup text>'
   ```

2. In the browser, choose **Pair with my iPhone** and create the passkey. Copy the text under the new
   code and pair:

   ```bash
   go run ./internal/cmd/phonesim pair --state .devdata/phone.json '<pairing text>'
   ```

3. Publish the test ledger. It appears in the browser:

   ```bash
   go run ./internal/cmd/phonesim publish --state .devdata/phone.json --inbox spec/vectors/mirror-1.3.json
   ```

`go run ./internal/cmd/phonesim --help` lists the other commands, such as `inbox` and `decide`, which
answer changes made in the browser. The state file holds private keys in clear, so never use the
simulator with real data. Git ignores `.devdata/`. To start over, stop the server and delete that
folder.

Work on reports, charts, accessibility, the browser app or the guides needs nothing from the app. A
change to `spec/`, or to what the phone sends or receives, needs a matching change in the app, so open
an issue first.

## What must never be committed

- Keys, tokens, `.env` files, databases, backups or real ledger snapshots.
- Real personal financial data, even in a test. Invent names, accounts, payees and amounts in
  fixtures.
- Personal details such as home-directory paths, hostnames or tailnet names. Use `example.com` and
  `ln-web.example.ts.net` in examples.
- Plans, reviews and working notes.

`scripts/check-public-tree.sh` catches the common cases, but it cannot recognise real ledger data.
That part is up to you and the reviewer.

## Where documents go

| Place | Contents | In Git |
|---|---|---|
| `README.md`, `SECURITY.md`, `CONTRIBUTING.md`, `AGENTS.md` | project information | yes |
| `docs/guide/` | guides for people who run Website | yes |
| `spec/` | protocol specification and test vectors | yes |
| anything else in `docs/` | plans, designs and notes | no, ignored on purpose |

Public documents, code comments and commit messages must make sense without the ignored notes, so do
not refer to them or use their numbering.

## Changes we will not accept

Anything that creates a hosted service or relay, exposes plaintext ledger data to the server, or
sends ledger data to a third party the user did not choose.
