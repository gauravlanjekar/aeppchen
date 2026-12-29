# Aeppchen design

Status: v0 is built and released as 0.1.0. The data service for [shared data](#6-shared-data) is built and not released yet. Section 9 lists what is still open.

## 1. Problem

Employees at larger companies can now build useful small apps with AI assistants. Hosting them is the gap:

- Claude artifacts and ChatGPT Sites tie the app and its data to the AI vendor.
- Going through the normal internal deployment process is too heavy for a small dashboard.
- Platform and security teams cannot see or control what is being shared.

Aeppchen gives those apps a governed home inside the company's own AWS account.

**Users:** employees who build apps, and colleagues who open them.
**Approvers:** the platform or security team that installs and runs Aeppchen.

## 2. Principles

1. **Apps are portable.** Every app is an ordinary project that runs without Aeppchen.
2. **Any AI can be the builder.** The interface is MCP. Claude is the first client, not a dependency.
3. **The platform enforces access.** Generated code is never responsible for login or for who may open an app.
4. **Private by default.** Sharing is always an explicit action.
5. **One opinionated app shape.** Fewer choices means fewer AI mistakes and one way to deploy everything.
6. **Near-zero cost when idle.**

### Non-goals

- An AI editor or code generator of our own
- Public websites or anonymous access
- A hosted, multi-company service: one installation serves one company
- Arbitrary languages and frameworks

## 3. Roadmap

The plans are the [milestones on GitHub](https://github.com/gauravlanjekar/aeppchen/milestones).

## 4. App format

```
my-app/
  app/               index.html, plus CSS, JavaScript and images as needed
  compose.yaml       runs the app without Aeppchen
```

Rules:

- Apps have no server code of their own, and never import a cloud SDK. To save data they call a
  [fixed API](#6-shared-data) on their own address.
- An exported app runs with `docker compose up`, or with any web server. Its shared data is not included yet, and the data
  API does not exist outside Aeppchen.

### Plain HTML, no build step

Apps are plain HTML, CSS and JavaScript. The target apps are small dashboards, trackers and forms, which do not need a framework. This gives us:

- **Small deploys**, which matters because files travel inside the tool call.
- **One copy of the truth.** The deployed files are the source, so any later session can edit them and reviewers see exactly what runs.
- **Nothing to build**, so no build service and no untrusted build scripts on the platform.

The cost is that larger apps with many screens are harder to maintain. React can be added later as an optional template. The platform only serves files, so nothing in v0 prevents it.

### Hosted libraries

The content policy blocks public CDNs, and copying a chart library into every app makes deploys large. Aeppchen therefore serves a small approved set itself:

- Served from every app's own origin at `/_aeppchen/lib/{name}/{version}/`, so the policy stays at `'self'`.
- Versions are pinned and never change, so an update cannot break an existing app.
- The starting set is Bootstrap, Chart.js and `aeppchen`, a small layer of our own that adds dark mode and one accessible chart style. Bootstrap was chosen because it is actively maintained and assistants know it well. Files are committed to the repository with checksums, so they can be reviewed. Admins can add more.
- The set stays small on purpose. The [rules for adding one](../packages/libraries/README.md) explain why.
- Exporting an app includes copies of the libraries it uses, so it still runs without Aeppchen.

### Artifact compatibility (v0)

| Artifact | Support |
|---|---|
| Self-contained HTML | Deploys as is |
| React component | The assistant rewrites simple ones as HTML. Complex ones are not supported in v0 |
| Loads scripts from a CDN | Switched to a hosted library where one exists; otherwise included in the app's own files, which works up to 60 KB for each library |
| Uses Claude-only features (storage, connectors, calling Claude) | Rejected, with a message naming the feature. Shared data does not replace them yet |

Deploying gives a warning for code that the content policy blocks, such as modules, fonts, frames or images from other sites. The patterns come from comparing them with what Chromium really blocks, for one real artifact and 26 samples. They cannot find an address that code puts together while running.

## 5. v0 architecture

```
Claude ──MCP──► control plane (Lambda) ──► S3          app files, all versions
                      │                ──► DynamoDB    apps, versions, access, events
                      └─ publishes ──────► CloudFront KeyValueStore

Employee ──► CloudFront  *.apps.company.com
                └─ viewer-request function
                     1. check the session cookie, or redirect to login
                     2. look up the app's current version
                     3. rewrite to /{appId}/{versionId}/...
                ├─► S3 (private, reachable only by CloudFront)
                └─► data Lambda ──► DynamoDB    shared data, only /_aeppchen/data/*
```

### Login

1. A visitor without a session is redirected to the control plane, which signs them in with the company's OIDC provider.
2. The control plane checks that they may open this app, and that the return address is a registered app.
3. It redirects back with a signed token that lasts about 60 seconds. The edge function exchanges it for a cookie.
4. The cookie names the user and the app, is `HttpOnly`, uses the `__Host-` prefix and expires after 1 hour.

The check runs in a CloudFront Function using an HMAC signature, rather than CloudFront's built-in signed cookies. The function can redirect to login instead of returning a 403, and is needed for version lookup anyway. The cost is that we own a small piece of security-critical code, which needs thorough tests and a review before release.

Each app has a session number (epoch) in the KeyValueStore, next to its live version. Every access change raises it, which ends all sessions for that app within seconds. People who still have access are signed in again without noticing.

### Versions

- Each deploy writes to a new S3 prefix and is never modified.
- Going live, and rolling back, only changes the version pointer.
- The version is part of the cached path, so no CloudFront invalidation is needed.
- Browsers are told not to store app files. In an early test, a browser kept showing the newer version after a rollback. It also avoids leaving company data in browser caches.
- `deploy`, `publish` and `rollback` return the live version and its checksums, so the assistant can prove what is live.

### Isolation

- **One origin per app.** Apps cannot read each other's cookies or storage.
- **The control plane uses a separate domain.** Subdomains of `apps.company.com` count as the same site, so `SameSite` cookies alone would not protect it from a malicious app.
- **Restrictive Content Security Policy.** Apps cannot call other sites. They can still send the visitor to another address with data in it, which browsers offer no reliable way to block, so deploying such code gives a warning.
- **Subdomains of the company domain are allowed**, with risks that the [installation guide](install.md) explains. A separate domain is safer.
- **Dedicated AWS account recommended** for the installation.

## 6. Shared data

Apps can save data that is the same for everyone who opens them.

**Status:** the data service and the tool that controls who may change data are built. They are not tested on a real AWS
installation yet. The helper code, the starter app and the instructions that teach an assistant to use it are not built, and
neither are export and restore of the data.

### Decision

Aeppchen offers one fixed HTTP API under `/_aeppchen/data/` on each app's address. One Lambda answers it and stores records
in one DynamoDB table. Apps bring **no server code and no SQL**.

Reasons:

- **Costs nothing when idle** to run. Stored data and backups cost a little.
- **Nothing to migrate.** Records are JSON, so a new version of an app needs no change to a database.
- **No app code on the server**, so there is nothing of an app's to build, review or isolate there.
- **Replaceable.** Apps see only the API, and only one file of code knows how records are stored in DynamoDB.

What we give up:

- No queries, sorting, filtering or reports on the server. An app reads a collection page by page and does the rest in the
  browser. The order of records means nothing.
- No relations between records, and no changes that cover several records at once.
- No partial changes: saving replaces the whole record.
- No live updates. An app asks whether something changed.
- No undo and no history for records.
- One table for all apps. They are kept apart by code, not by separate permissions.
- Small apps only: by default 10,000 records and 20 MB for each app, and 100 KB for each record.
- An app that needs its own backend or a relational database does not fit.

### API

| Request | Does |
|---|---|
| `GET /_aeppchen/data/` | Returns a number that changes with every change, the number of records, their size, and whether the person may change them |
| `GET /_aeppchen/data/{collection}?after={id}` | One page of records |
| `GET /_aeppchen/data/{collection}/{id}` | One record |
| `PUT /_aeppchen/data/{collection}/{id}` with `{ rev, data }` | Creates (`rev` 0) or replaces a record |
| `DELETE /_aeppchen/data/{collection}/{id}?rev={rev}` | Deletes a record |

- The browser makes the ID of a record, a UUID, once for each action of a person. A create that is repeated after a lost
  reply therefore does not make a second record.
- Every change names the revision it is based on. If someone else changed the record meanwhile, the reply is 409 with the
  current record.
- **Writes need the SHA-256 of the body** in the header `x-amz-content-sha256`, also the empty body of DELETE. CloudFront
  signs the request to the Lambda, and AWS refuses it without the hash.

Who may do what, and what is checked, is described for [security teams](security.md#shared-data).

## 7. MCP tools

| Tool | Purpose |
|---|---|
| `list_apps` | Apps the caller owns |
| `get_app` | Details, URL, access and versions |
| `deploy` | Publish a small app with files sent inline. A new name becomes a private app |
| `add_files` / `publish` | Send a larger app in several calls, then make it live. A published version can never change |
| `get_source` | Fetch the live files so any later session can edit the app |
| `get_started` | Rules for apps, the hosted libraries and a starter template, for assistants without the skill |
| `rollback` | Make an earlier version live |
| `export_app` | A link where the owner downloads the app as a zip file |
| `set_access` | Private, named people, or the whole company |
| `set_data_access` | Who can change and delete an app's shared data: only the owner, or everyone who can open it |
| `set_online` / `delete_app` | Take an app offline or bring it back; delete it with 23 days to undo |
| `erase_version` | Erase one old version for good |

- Callers sign in with OAuth, backed by the company's identity provider. Every call acts as that employee.
- Each sign-in from Claude is a record on the server, checked on every call. It ends after 7 days however often it is refreshed. Using an old refresh token ends it, because someone else may hold a copy. An admin can revoke all of a person's sign-ins at once.
- Each time Claude renews its access, Aeppchen asks the login provider whether the account still exists. For that it keeps the provider's refresh token, encrypted with a KMS key.
- Guests can open apps they are invited to by name, and nothing else.
- `deploy` and `publish` take the version the change was based on, and fail if someone else has deployed since.
- An assistant can delete an app only with 23 days to undo. Its shared data is then gone from backups about 30 days after
  deleting. It can erase a single old version for good. Only an admin can erase an app at once.
- Opening an app to the whole company, or letting everyone change its shared data, needs the owner's click on a page of Aeppchen, so that hidden instructions in a document cannot make an assistant do it.
- Limits on size, versions, apps and changes per hour protect against mistakes and assistants stuck in a loop.
- Every change is recorded as an event.

An invitation starts as a sign-in name. When that person first opens the app, it is tied to their permanent user ID, because names can change or be reassigned.

Roles are **owner** and **viewer**. Only owners change an app or its access. Admins can take apps offline, delete them and change their owner.

A **skill** is delivered by the connector itself, through the MCP Skills extension, so users install nothing and it updates with the server. `get_started` serves the same files to clients that cannot load skills. It teaches the assistant the app format, the template, the hosted libraries, artifact conversion and the deploy steps.

## 8. Technology

| Area | Choice |
|---|---|
| Language | TypeScript throughout |
| Installation | One Terraform module |
| Per-app resources | Created by the control plane, not Terraform |
| Shared data | DynamoDB behind a fixed API, see [section 6](#6-shared-data) |
| Tests | Run locally against simulated AWS services and a simulated login provider |

```
packages/control-plane    MCP server, login, deploy logic
packages/edge             CloudFront function
packages/libraries        hosted libraries, with checksums
skill/                    instructions for the assistant, and the starter app
infra/terraform           installation module
```

## 9. Open points for v0

- An independent security review
- Trying about ten real artifacts, and recording what breaks
- Measuring the edge function's compute use
- Trying [shared data](operations.md#testing-shared-data-after-deploying) on a real AWS installation
- A pilot company. It should also tell us whether a public address behind the company login is acceptable. An AWS WAF IP allowlist is the first answer if not. VPN-only access would need a different entry point

## 10. Lessons so far

- Claude can send at most about 64 KB in one tool call, so larger apps need several calls. This worked for a 200 KB app.
- Cowork's network rules block direct uploads to S3 by default. Files therefore go through the connector.
- Claude keeps a saved list of a connector's tools until the connector is refreshed. Changes to tools must stay compatible with the old list.
- The CloudFront runtime rejects some JavaScript that Node.js accepts, such as `await` inside call arguments. Test edge code with `aws cloudfront test-function` before a release.
- Entra leaves groups out of the login token for people in more than 200 groups. Sharing by group must look them up separately.
