# Aeppchen

*Aeppchen* is German for "little apps". Say it like "EP-shen".

Let employees publish the small apps they build with AI, on your company's own AWS account and behind your company login.

Someone asks Claude for a dashboard, says "deploy it to Aeppchen", and gets a link. Only the people they choose can open it.

![A sales dashboard with charts and a table, hosted on Aeppchen](docs/images/example-app.png)

> **Early version.** It works from start to finish and has tests, but no independent security review yet. Try it in a test
> account, and do not store confidential data in it.

## What you get

- **For employees:** build, change, share and roll back apps by talking to Claude. New apps are private. Opening one to the
  whole company needs a click by its owner.
- **For admins:** a page with every app, its owner and who can open it. Admins can take apps offline, delete them and change
  owners, but cannot open private ones.
- **For the company:** apps, access and history stay in your AWS account. Any app can be downloaded, with
  everything it needs to run without Aeppchen.

![The admin page with a list of apps, their owners and status](docs/images/admin.png)

## What it does not do yet

- **Shared data.** Apps have no backend or database. What visitors enter stays in their own browser. This is planned next.
- **Other platforms.** It runs on AWS. The login is tested with Microsoft Entra ID, and the connector with Claude. Both use
  open standards (OpenID Connect and MCP), so others may work.
- **React.** Apps are plain HTML, CSS and JavaScript. Claude rewrites simple React components.

## How it works

```
Claude ───► control plane (Lambda) ───► S3 and DynamoDB
                     │
Employee ─► CloudFront, checks the login ─► app files in S3
```

Everything is serverless. The encryption key costs about 1 US dollar a month, and the rest is paid by use.

## Try it

You need an AWS account with a domain in Route 53, a Microsoft Entra ID directory, Terraform and Node.js 22.18 or later.
Follow the [installation guide](docs/install.md).

To run the tests, which need no accounts:

```bash
npm ci && npm test
```

## More

- [Using Aeppchen](docs/using.md): for the people who build and open apps
- [Running it](docs/operations.md): alerts, upgrades, recovery and troubleshooting
- [For security teams](docs/security.md): data, access, permissions and known limits
- [Design](docs/design.md): how it is built, and why
- [Changelog](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md)
- [Reporting a security problem](SECURITY.md)

[MIT licence](LICENSE). Hosted libraries in `packages/libraries/files` keep their own licences, which are next to them.
