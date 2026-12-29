<div align="center">

<img src="docs/images/logo.svg" width="96" alt="Aeppchen logo: a little app that smiles">

# Aeppchen

**Little apps, built with AI, at home in your own cloud.**

[Try it](#try-it) · [How it works](#serverless-from-end-to-end) · [For security teams](docs/security.md) · [MIT licence](LICENSE)

</div>

Your colleagues already build useful little apps with AI: a sales dashboard, a task tracker, a calculator. Aeppchen gives
those apps an address in **your company's own AWS account**, behind **your company login**.

*Aeppchen* is German for "little apps". Say it like "EP-shen".

<img src="docs/images/demo.svg" width="100%" alt="Someone asks Claude to build a dashboard and deploy it to Aeppchen. They get a link on the company's own address. Asha, who is invited, can open it. Ben, who is not, cannot.">

> **Early version.** It works from start to finish and has tests, but no independent security review yet. Try it in a test
> account, and do not store confidential data in it.

## Keep your apps when you change your AI

ChatGPT Sites and Claude artifacts are a quick way to share what you made. But the apps then live on the AI vendor's
platform. If your company changes its AI tool, every app needs a new home, links can break, and access has to be set up
again.

With Aeppchen, the AI builds the app and your company keeps it:

| | On the AI vendor's platform | With Aeppchen |
|---|---|---|
| **Where apps live** | In the vendor's cloud | In your own AWS account |
| **Who can open them** | Managed in the vendor's product | Your company login. Colleagues need no AI account |
| **If you change your AI tool** | Apps have to move | Apps, links and access stay as they are |
| **If you leave** | Export each app and find it a new home | Download any app as a zip file that runs on any web server |
| **Who controls the platform** | The vendor | You. It is open source under the MIT licence |

How that works:

- **Apps are plain HTML, CSS and JavaScript.** There is no special format and nothing to build.
- **The AI connects through an open standard**, [MCP](https://modelcontextprotocol.io). Claude is the one we have tested. Others that
  support MCP may work.
- **You can leave Aeppchen too.** An exported app comes with everything it needs to run without it.

## What you get

![A sales dashboard with charts and a table, hosted on Aeppchen](docs/images/example-app.png)

- **For employees:** build, change, share and roll back apps by talking to Claude. New apps are private. Opening one to the
  whole company needs a click by its owner.
- **For admins:** a page with every app, its owner and who can open it. Admins can take apps offline, delete them and change
  owners, but cannot open private ones.
- **For the company:** apps, access and history stay in your AWS account, with limits and email alerts.

![The admin page with a list of apps, their owners and status](docs/images/admin.png)

## Serverless from end to end

Neither the apps nor the admin side need a server, a container or a cluster. There is no operating system to patch, and you pay by use.
When nobody uses it, the main fixed cost is an encryption key for about 1 US dollar a month.

<img src="docs/images/architecture.svg" width="100%" alt="Architecture. Colleagues open apps through CloudFront, where a small function checks every request before files come from S3. Claude and admins use a Lambda function, which signs people in with the company login, stores new versions in S3 and keeps names, access and history in DynamoDB.">

| Part | Runs on | What it does |
|---|---|---|
| **The apps** | CloudFront and S3 | A small function checks every request before it reaches an app's files. Each app has its own address, so apps cannot read each other's data in the browser |
| **The admin side** | Lambda and DynamoDB | Tools for Claude, sign-in, the admin page and the clean-up |

One hundred apps need the same few AWS resources as one. Terraform sets everything up. The [design](docs/design.md) explains
the details and the reasons.

## What it does not do yet

- **Shared data, ready to use.** The service that stores it is built, but not tried on AWS yet. Claude does not know how to
  use it and there is no starter app. So in apps you build with Claude today, what visitors enter stays in their own browser.
  Apps have no server code of their own.
- **Other platforms.** Aeppchen itself runs on AWS, while exported apps run anywhere. The login is tested with Microsoft Entra
  ID. It uses the open standard OpenID Connect, so others may work.
- **React.** Claude rewrites simple React components as plain HTML.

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

Aeppchen is an independent project. It is not connected to OpenAI, Anthropic, Amazon or Microsoft.
