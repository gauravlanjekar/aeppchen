# Installing Aeppchen

An early version. Use a test account, and do not store confidential data in it. For everything after the installation, see
[Running Aeppchen](operations.md). For your security team, see [For security teams](security.md).

Plan about an hour. You need:

- **AWS:** an account, ideally one used only for this, with a Route 53 hosted zone for your domain, and permission to create
  IAM roles, S3 buckets, CloudFront distributions and DNS records. The AWS command line tool must be signed in to it.
- **Entra ID:** permission to register an application.
- **Claude:** permission to add a custom connector. On Team and Enterprise plans, an owner may have to do that.
- **On your computer:** Node.js 22.18 or later, Terraform 1.6 or later, and Git.

Get the code first:

```bash
git clone https://github.com/gauravlanjekar/aeppchen.git && cd aeppchen
```

## 1. Register the app in Entra ID

1. In the Entra admin center, go to **App registrations** and choose **New registration**.
2. Give it a name, such as `aeppchen`, and choose **Accounts in this organizational directory only**. Leave the redirect URI
   empty.
3. From the overview, note the **Application (client) ID** and the **Directory (tenant) ID**.
4. Go to **Token configuration**, choose **Add optional claim**, then **ID**, tick **acct** and click **Add**. Aeppchen needs
   it to tell guests from employees.
5. Under **Users**, look up your own **Object ID**. It makes you an Aeppchen admin.

## 2. Settings

Create `infra/terraform/terraform.tfvars`. Git ignores it. Use your own values:

```
region         = "eu-central-1"
zone_name      = "example.com"
apps_domain    = "apps.example.com"
oidc_issuer    = "https://login.microsoftonline.com/<tenant ID>/v2.0"
oidc_client_id = "<client ID>"
admin_ids      = ["<object ID of each admin>"]
alert_email    = "<who gets alerts>"
allow_destroy  = true # test installations only
```

### Choosing the domain

A subdomain of the company domain, such as `apps.example.com`, works. Check it with your security team first, because
browsers treat it as part of the same site as the company's other addresses:

- Any app can read cookies that are set for all of `example.com`, unless they are marked `HttpOnly`.
- Any app can set cookies for all of `example.com`, which can break or confuse logins on other company sites.

Aeppchen's own login is protected against both. A separate domain used only for apps avoids them entirely. Decide before
people share links, because changing the domain later breaks them.

## 3. Build and apply

In the folder with the code:

```bash
npm ci && npm run build
```

```bash
terraform -chdir=infra/terraform init
```

```bash
terraform -chdir=infra/terraform apply
```

The certificate and CloudFront can take several minutes. The provider versions are pinned in `.terraform.lock.hcl`.

AWS then sends a message to `alert_email`. **Click the link in it**, or no alerts will arrive.

**Keep the Terraform state.** By default it is the file `infra/terraform/terraform.tfstate` on your computer. Without it, you
cannot update or remove the installation properly. For more than a test, store it in a private S3 bucket with versioning, using
Terraform's [S3 backend](https://developer.hashicorp.com/terraform/language/backend/s3). It holds no secrets, but describes the
whole installation.

## 4. Connect the login provider

1. In the app registration, go to **Authentication** and add the `redirect_uri` output as a redirect URI of type **Web**.
2. Go to **Certificates & secrets**, create a client secret, and copy its **value**. Entra shows it only once.
3. Store it in AWS with this command, using your own region. It asks for the secret, so that it does not end up in your history:

```bash
printf 'Client secret: '; read -rs SECRET; echo; aws ssm put-parameter --type SecureString --overwrite --region eu-central-1 --name "$(terraform -chdir=infra/terraform output -raw secret_param)" --value "$SECRET"; unset SECRET
```

4. Add the day it expires to `terraform.tfvars`, and apply again. You then get reminders from 30 days before. After that day,
   nobody can sign in:

```
oidc_secret_expires = "2027-06-30"
```

## 5. Connect Claude

Add the `connector_url` output as a custom connector, without a client ID or secret, and sign in with a company account.

## 6. Check that it works

1. Ask Claude: "Build a small test page and deploy it to Aeppchen as `hello-test`."
2. Open the link. You should have to sign in, unless your browser is already signed in.
3. Open the link as a second person, or in a private window with a test user. They should see **No access**.
4. Ask Claude to share it with that person by sign-in name. They should now see it.
5. Open the `admin_url` output, find `hello-test` and delete it.

Then send your colleagues [Using Aeppchen](using.md).

If something fails, see [Troubleshooting](operations.md#troubleshooting).

## 7. The skill

Aeppchen delivers its skill through the connector, so there is nothing for users to install.

- On Team and Enterprise plans, the organization must first allow skills from connectors in Claude's settings.
- According to Claude's documentation, a skill can take up to a day to appear the first time, and hours after a change.
- Without it, Claude gets the same instructions from the `get_started` tool.

To use the skill before then, zip the folder and add it in Claude's skill settings. Remove that copy once the
connector's own skill appears, because an uploaded copy does not update.

```bash
(cd skill && zip -r ../aeppchen-skill.zip aeppchen)
```

## Guests

Guests of the company directory can open apps they are invited to by name. They cannot create apps, and apps shared with
the whole company are closed to them. Invitations that are not used within 30 days expire.

To decide exactly who may sign in at all, open the app in Entra ID under **Enterprise applications**, set **Assignment
required** to yes in its properties, and add people under **Users and groups**. This applies to viewers too.
