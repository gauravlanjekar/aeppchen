# Aeppchen design

Status: v0 is built and released as 0.1.0. Section 9 lists what is still open. Statements marked **[verify]** are assumptions about v1 that nobody has tested yet.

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

| Version | Adds |
|---|---|
| **v0** | Plain HTML apps with a hosted library set, company login, sharing with people, versions, rollback |
| **v1** | A backend and a Postgres database per app, migrations, logs |
| **v2** | Sharing by identity-provider group, audit log view, more admin roles |
| Later | Optional React template, Kubernetes driver, custom domains, scheduled jobs, file uploads |

## 4. App format

```
my-app/
  app/               index.html, plus CSS, JavaScript and images as needed
  api/               Hono on Node.js                (v1)
  migrations/        numbered, forward-only .sql    (v1)
  compose.yaml       runs the app without Aeppchen
  Dockerfile                                        (v1)
```

Rules:

- App code never imports a cloud SDK. In v1 the backend receives `DATABASE_URL`, and the signed-in user as a request header.
- The backend is served under `/api` on the same origin as the frontend.
- An exported app runs with `docker compose up`, or with any web server.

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
| Uses Claude-only features (storage, connectors, calling Claude) | Rejected, with a message naming the feature |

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
                └─► S3 (private, reachable only by CloudFront)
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

## 6. MCP tools (v0)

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
| `set_online` / `delete_app` | Take an app offline or bring it back; delete it with 30 days to undo |
| `erase_version` | Erase one old version for good |

- Callers sign in with OAuth, backed by the company's identity provider. Every call acts as that employee.
- Each sign-in from Claude is a record on the server, checked on every call. It ends after 7 days however often it is refreshed. Using an old refresh token ends it, because someone else may hold a copy. An admin can revoke all of a person's sign-ins at once.
- Each time Claude renews its access, Aeppchen asks the login provider whether the account still exists. For that it keeps the provider's refresh token, encrypted with a KMS key.
- Guests can open apps they are invited to by name, and nothing else.
- `deploy` and `publish` take the version the change was based on, and fail if someone else has deployed since.
- An assistant can delete an app only with 30 days to undo. It can erase a single old version for good. Only an admin can erase an app at once.
- Opening an app to the whole company needs the owner's click on a page of Aeppchen, so that hidden instructions in a document cannot make an assistant do it.
- Limits on size, versions, apps and changes per hour protect against mistakes and assistants stuck in a loop.
- Every change is recorded as an event.

An invitation starts as a sign-in name. When that person first opens the app, it is tied to their permanent user ID, because names can change or be reassigned.

Roles are **owner** and **viewer**. Only owners change an app or its access. Admins can take apps offline, delete them and change their owner.

A **skill** is delivered by the connector itself, through the MCP Skills extension, so users install nothing and it updates with the server. `get_started` serves the same files to clients that cannot load skills. It teaches the assistant the app format, the template, the hosted libraries, artifact conversion and the deploy steps.

## 7. v1 direction

Not final, but v0 should not block it.

- **Backend:** one Lambda per app, each with its own minimal IAM role, routed from `/api/*`.
- **Database:** one Aurora Serverless v2 Postgres cluster, with a database and a login per app.
- **Migrations:** run by the platform before the new version goes live. Destructive statements need explicit confirmation from the user, and a per-app dump is taken first. A cluster snapshot is not enough, because it cannot restore a single app.
- **Rollback:** restores code, not data. Migrations should therefore remain compatible with the previous version.
- **Network:** backends have no internet access by default.
- **Driver interface:** AWS-specific deployment code stays behind one interface, so Kubernetes can be added later.

Known issues to resolve:

- Aurora takes roughly 15 seconds or more to resume from a pause **[verify]**. Admins choose between cheaper and always warm.
- Many Lambdas can exhaust Postgres connections. Start with one connection per instance and a concurrency limit per app. RDS Proxy may prevent Aurora from pausing **[verify]**.
- CloudFront's access control for Lambda function URLs may require browsers to send a body hash on writes **[verify]**. API Gateway is the fallback.

## 8. Technology

| Area | Choice |
|---|---|
| Language | TypeScript throughout |
| Installation | One Terraform module |
| Per-app resources | Created by the control plane, not Terraform |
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
- A pilot company. It should also tell us whether a public address behind the company login is acceptable. An AWS WAF IP allowlist is the first answer if not. VPN-only access would need a different entry point

## 10. Lessons so far

- Claude can send at most about 64 KB in one tool call, so larger apps need several calls. This worked for a 200 KB app.
- Cowork's network rules block direct uploads to S3 by default. Files therefore go through the connector.
- Claude keeps a saved list of a connector's tools until the connector is refreshed. Changes to tools must stay compatible with the old list.
- The CloudFront runtime rejects some JavaScript that Node.js accepts, such as `await` inside call arguments. Test edge code with `aws cloudfront test-function` before a release.
- Entra leaves groups out of the login token for people in more than 200 groups. Sharing by group must look them up separately.
