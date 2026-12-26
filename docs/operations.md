# Running Aeppchen

For the people who look after an installation. Commands use the region `eu-central-1` and the default name `aeppchen`. Change
them if yours differ.

## The admin page

The `admin_url` output lists every app, its owner and who can open it. Only the people in `admin_ids` can see it. Admins
cannot open apps that are not shared with them. For each app they can see its history and:

- take it offline and bring it back. The owner cannot undo this
- delete it, which erases it after 30 days, or erase it now
- give it to a new owner, who must have signed in to Aeppchen before

Erased apps cannot be recovered. Their history stays, and database backups keep names and owners for up to 35 days.
CloudFront can hold copies of erased files for about a day, but nobody can open them.

To add or remove an admin, change `admin_ids` and apply again.

## Alerts

With `alert_email` set, you get an email when something needs you. Confirm the address once, with the link that AWS sends.

| Alert | What it means | What to do |
|---|---|---|
| `aeppchen-secret-expiry` | The login provider's client secret expires soon, or has expired | [Replace it](#replacing-the-client-secret) |
| `aeppchen-login` | Sign-ins fail for a reason that affects everybody | Read the log for `ALERT login`. Often the client secret has expired |
| `aeppchen-job-failing` | The job that runs every 5 minutes keeps failing. Access changes may not reach visitors, and deleted files may not be erased | Read the log. You get another email when it works again |
| `aeppchen-job-stopped` | Nothing has run for 30 minutes | Check the Lambda and its concurrency limits in AWS |
| Budget | The AWS account costs more than `alert_monthly_usd` | See [Limits and costs](#limits-and-costs) |

To read the log of the last hour:

```bash
aws logs tail /aws/lambda/aeppchen-control-plane --region eu-central-1 --since 1h
```

To test that emails arrive:

```bash
aws cloudwatch set-alarm-state --region eu-central-1 --alarm-name aeppchen-login --state-value ALARM --state-reason "Test"
```

## Replacing the client secret

1. In the app registration in Entra ID, create a new client secret and copy its **value**. Keep the old one for now.
2. Store it with the same command as in [the installation](install.md#4-connect-the-login-provider). It is used within 5 minutes.
3. Change `oidc_secret_expires` in `terraform.tfvars` and apply.
4. Sign in to the admin page to check. Then delete the old secret in Entra ID.

## Removing a person

When someone leaves, disable their account with the login provider. They can then no longer sign in. What is already open
ends within about an hour: apps in their browser, the admin page, and Claude, because Aeppchen asks the login provider
each time Claude renews its access. If the login provider cannot be reached, Claude cannot renew until it is back.

To end their Claude access at once, use this command. `USER_ID` is their **object ID** in Entra ID:

```bash
USER_ID="..."; aws dynamodb put-item --region eu-central-1 --table-name aeppchen --item "{\"pk\":{\"S\":\"USER#$USER_ID\"},\"sk\":{\"S\":\"REVOKED\"},\"revokedBefore\":{\"N\":\"$(date +%s)\"}}"
```

It takes effect on their next request. If the account is enabled again, they simply reconnect Claude. Their apps stay
online.

## Limits and costs

| Setting in `limits` | Default | |
|---|---|---|
| `versionMegabytes` | 25 | Size of one version |
| `versionsPerApp` | 20 | Published versions kept, besides the live one. Older ones are erased every night |
| `draftDays` | 7 | Unfinished uploads are erased after this many days |
| `appsPerPerson` | 25 | |
| `changesPerHour` | 200 | Changes one person can make through an assistant |

To change some of them, add for example `limits = { appsPerPerson = 50 }` to the settings and apply again.

AWS also sends an email to `alert_email` when the costs of the **whole AWS account** pass `alert_monthly_usd` (20 by default),
or are forecast to. It is only a warning: costs show up hours late, and nothing is switched off. To limit how many requests
the Lambda handles at once, set `max_concurrency`.

## What apps can do with data

The browser stops apps from calling other sites. It cannot stop an app from sending the visitor to another address with data
in the link. Aeppchen points out common code for that when an app is published, but someone determined can hide it.
Treat an app like a document from a colleague: whoever wrote it can see what visitors type into it, if they want to.

## Upgrading

1. Read the [changelog](../CHANGELOG.md) for anything you must do.
2. Get the new version and build it:

```bash
git pull && npm ci && npm run build
```

3. See what would change. **Stop if Terraform wants to destroy or replace the table or the bucket:**

```bash
terraform -chdir=infra/terraform init && terraform -chdir=infra/terraform plan
```

4. Apply it, and open one app to check:

```bash
terraform -chdir=infra/terraform apply
```

If the changelog mentions new tools, each person refreshes the connector in Claude's settings. Apps stay online during an
upgrade. To go back, check out the earlier version and repeat the steps, unless the changelog says that this is not possible.

## Recovering

What can be recovered:

| Lost | Can it be recovered? |
|---|---|
| An app deleted less than 30 days ago | Yes: **Bring back online** on the admin page |
| An older version of an app | Yes, by its owner through Claude, while it is among the newest 20 |
| The database | Yes, to any second of the last 35 days, with the steps below |
| App files erased by Aeppchen, or deleted in S3 | **No.** There is no second copy, so that erasing really erases |
| The Terraform state | Only from your own copy |

### Restoring the database

**These steps have not been tried on a real installation yet.** Try them in a test installation before you rely on them.

Restoring takes the whole installation back to that moment. Later changes to apps and access are lost: people removed since
then can open apps again until you remove them once more. Write down recent changes from the log first.

1. Restore into a new table. Use a time before the damage, in UTC:

```bash
aws dynamodb restore-table-to-point-in-time --region eu-central-1 --source-table-name aeppchen --target-table-name aeppchen-restored --restore-date-time 2027-01-31T12:00:00Z
```

2. Wait until it is ready, which can take an hour:

```bash
aws dynamodb wait table-exists --region eu-central-1 --table-name aeppchen-restored
```

3. Add `table_name = "aeppchen-restored"` to `terraform.tfvars`.
4. Tell Terraform to use the new table and to leave the old one alone:

```bash
terraform -chdir=infra/terraform state rm aws_dynamodb_table.main
```

```bash
terraform -chdir=infra/terraform import aws_dynamodb_table.main aeppchen-restored
```

5. Apply. This also turns backups on for the new table. Terraform must **not** want to replace it:

```bash
terraform -chdir=infra/terraform apply
```

6. [Replace the signing secrets](#replacing-the-signing-secrets), so that everyone signs in again with the restored access.
7. Check the admin page, and tell owners to check who can open their apps. Delete the old table when you no longer need it.

## Replacing the signing secrets

Aeppchen makes two secrets by itself and keeps them encrypted in AWS Parameter Store. If one may have leaked, delete
both, and new ones replace them within about 10 minutes. Everyone then signs in again and reconnects Claude:

```bash
aws ssm delete-parameters --region eu-central-1 --names /aeppchen/signing-secret /aeppchen/viewer-secret
```

The secret that protects apps is also in the CloudFront key-value store, because the check in front of the apps reads it
there. Anyone who can read that store or these parameters can open every app, so limit who has that access.

## Troubleshooting

| Problem | Likely cause |
|---|---|
| "Sign-in failed" with a message about `acct` | The optional claim is missing. See [the installation](install.md#1-register-the-app-in-entra-id) |
| "Sign-in failed" for everyone | The client secret is wrong or has expired, or its ID was stored instead of its value. Look for `ALERT login` in the log |
| Entra shows an error about the redirect URI | The `redirect_uri` output is missing in the app registration, or has the type **Single-page application** instead of **Web** |
| An app does not open right after the installation | DNS and CloudFront can take some minutes |
| Terraform cannot create the certificate | The hosted zone is in another account, or the domain does not point to it yet |
| Claude does not show new tools | Refresh the connector in Claude's settings |
| Someone invited sees "No access" | The sign-in name differs from their email address. The page shows the right one. Or the invitation is older than 30 days |

## Removing it

With `allow_destroy = true`, this deletes every app:

```bash
terraform -chdir=infra/terraform destroy
```

Then delete the secrets, which Terraform does not manage:

```bash
aws ssm delete-parameters --region eu-central-1 --names /aeppchen/oidc-client-secret /aeppchen/signing-secret /aeppchen/viewer-secret
```
