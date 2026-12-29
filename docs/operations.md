# Running Aeppchen

For the people who look after an installation. Commands use the region `eu-central-1` and the default name `aeppchen`. Change
them if yours differ.

## The admin page

The `admin_url` output lists every app, its owner and who can open it. Only the people in `admin_ids` can see it. Admins
cannot open apps that are not shared with them. For each app they can see its history and:

- take it offline and bring it back. The owner cannot undo this
- delete it, which erases it after 23 days, or erase it now
- give it to a new owner, who must have signed in to Aeppchen before. Only the new owner can then change the app's
  [shared data](#shared-data), until they decide otherwise

The page of an app also says who can change its shared data. It does not show the data.

Erasing an app removes its files and its shared data. This can take more than one run of the job that runs every 5
minutes, and the page says **Being erased** until it is done. Erased apps cannot be recovered. Their history stays.
Backups of shared data keep it for 7 more days, so it is gone about 30 days after deleting. Database backups keep names,
owners and file names for up to 35 days. CloudFront can hold copies of erased files for about a day, but nobody can open
them.

To add or remove an admin, change `admin_ids` and apply again.

## Alerts

With `alert_email` set, you get an email when something needs you. Confirm the address once, with the link that AWS sends.

| Alert | What it means | What to do |
|---|---|---|
| `aeppchen-secret-expiry` | The login provider's client secret expires soon, or has expired | [Replace it](#replacing-the-client-secret) |
| `aeppchen-login` | Sign-ins fail for a reason that affects everybody | Read the log for `ALERT login`. Often the client secret has expired |
| `aeppchen-job-failing` | The job that runs every 5 minutes keeps failing. Access changes may not reach visitors, and deleted files and shared data may not be erased | Read the log. You get another email when it works again |
| `aeppchen-job-stopped` | Nothing has run for 30 minutes | Check the Lambda and its concurrency limits in AWS |
| `aeppchen-data` | 3 or more faults in the shared data Lambda within 15 minutes. Apps may be unable to read or save | Read the [log of shared data](#the-log-of-shared-data) for `ALERT data:` |
| `aeppchen-data-failing` | The shared data Lambda stopped with an error or ran out of time, 3 or more times within 15 minutes | Read the same log. There may be no `ALERT` line. Look for timeouts and failed starts |
| `aeppchen-data-busy` | More than `alert_data_requests_per_hour` requests for shared data in one hour (100,000 by default). This costs money | Look for an app that asks far too often. If your installation is large, raise the value |
| `aeppchen-data-throttled` | AWS turned away requests for shared data, because too many ran at once | Look for an app that asks all the time, then see [Load](#load) |
| `aeppchen-control-plane-throttled` | AWS turned away requests to the control plane. People may be unable to sign in | Too many requests run at once in the account. See [Load](#load) |
| Budget | The AWS account costs more than `alert_monthly_usd`, or is forecast to. More emails follow at 3 and 10 times that amount | See [Limits and costs](#limits-and-costs) |

The default `alert_data_requests_per_hour` of 100,000 is about 280 open apps that each check for changes every 10 seconds.
An installation of more than a few hundred people should raise both `alert_data_requests_per_hour` and
`alert_monthly_usd`. For 1,000 people who keep an app open all day, `alert_data_requests_per_hour = 500000` fits.

To read the log of the last hour:

```bash
aws logs tail /aws/lambda/aeppchen-control-plane --region eu-central-1 --since 1h
```

To test that emails arrive:

```bash
aws cloudwatch set-alarm-state --region eu-central-1 --alarm-name aeppchen-login --state-value ALARM --state-reason "Test"
```

## Shared data

Apps can save data that everyone who can open them sees. It is kept in a second table, `aeppchen-data`, and served by a
second Lambda, also named `aeppchen-data`. The [design](design.md#6-shared-data) explains how it works.

**This part is new. It has not run on a real installation yet.** Run the [tests](#testing-shared-data-after-deploying)
before people use it. There is no helper code, starter app or instructions for Claude for it yet.

Only the owner of an app can change its data, unless the owner allows everyone who can open it. Everyone who can open
the app can read all of it.

### The log of shared data

```bash
aws logs tail /aws/lambda/aeppchen-data --region eu-central-1 --since 1h
```

Each save or delete is one line in JSON with the time (`at`), `app`, `action`, person (`by`), `collection`, `id` and
revision (`rev`). Reading is not logged. The contents of records are never logged. Lines are kept for 90 days.

| `action` | Meaning |
|---|---|
| `data_create`, `data_change`, `data_delete` | A record was saved or deleted. `repeated` means that it was already stored |
| `data_refused` | A person reached a limit (`code`), for reading or changing (`kind`). Only the first refusal in a minute is logged, by each running copy of the Lambda |
| `data_write_unsure` | A save or delete ended as busy or failed. It may still have been stored. `path` names the record |

A fault is a line `ALERT data: step=... error=... request=...`. `step` is where it happened: `session`, `limit`, `app`,
`read` or `write`. `error` is the name of the error, and `request` is an ID of the request in AWS.

A change of who can change shared data is in the history of the app and in the control plane's log, as
`set_data_access`. If erasing shared data fails, the control plane's log says `erase_data_postponed`, and it tries again
every 5 minutes. You get the `aeppchen-job-failing` email if it still fails an hour after erasing began, or if an app is
still not erased a day after erasing was due.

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

The command does not end what is open in their browser. Until their session ends, which takes up to an hour, they can still
change and delete the shared data of apps that let them. To end that at once, take the app offline, or change who can
open it. Both end all sessions of that app.

Their sign-in name stays on the records they saved.

## Limits and costs

| Setting in `limits` | Default | |
|---|---|---|
| `versionMegabytes` | 25 | Size of one version |
| `versionsPerApp` | 20 | Published versions kept, besides the live one. Older ones are erased every night |
| `draftDays` | 7 | Unfinished uploads are erased after this many days |
| `appsPerPerson` | 25 | |
| `changesPerHour` | 200 | Changes one person can make through an assistant |
| `recordKilobytes` | 100 | Size of one record of shared data. At most 350 |
| `recordsPerApp` | 10000 | Records of one app |
| `dataMegabytesPerApp` | 20 | Shared data of one app, all records together |
| `requestsPerMinute` | 120 | Requests for shared data by one person in one app |
| `changesPerMinute` | 30 | Saves and deletes by one person in one app. They count as requests too |

To change some of them, add for example `limits = { appsPerPerson = 50 }` to the settings and apply again.

AWS also sends an email to `alert_email` when the costs of the **whole AWS account** pass `alert_monthly_usd` (20 by default),
or are forecast to, and again at 3 and 10 times that amount. It is only a warning: costs show up hours late, and nothing is
switched off. To limit how many requests the control plane handles at once, set `max_concurrency`.

### Costs of shared data

Shared data costs nothing while nobody uses it and nothing is stored. Stored data and backups cost a little. For 100 people
and 50 apps with light use, expect a few US dollars a month.

Apps that keep checking for changes cost more. 1,000 people with an app open all working day, checking every 10 seconds,
cost about 230 to 330 US dollars a month in Frankfurt, and about three times as much if the tabs stay open day and night.
Large data that everyone reloads after each change costs far more.

One person in one app can cause at most about 24 US dollars a day with requests that are accepted. Requests beyond the
limits are refused, but each still costs a little: a loop that ignores the refusals costs about 16 US dollars a day at 100
requests a second, and about 160 at 1,000. An app that is broken for many people multiplies this.

These are estimates from list prices of December 2026, not measurements. The cost alert only warns, hours later, and
switches nothing off. An email also arrives when apps ask for data unusually often.

### Load

All Lambda functions in one region of an AWS account share a limit of requests that can run at the same time. The request
limits above do **not** limit load, because a refused request still starts the Lambda. So an app with a faulty loop can use
up the whole limit, and then nobody can sign in.

`data_max_concurrency` prevents this: it is the most requests the shared data Lambda handles at once. **The default is
`-1`, which means no limit.** We suggest:

```
data_max_concurrency = 50
```

This is a starting value that we have not load tested. To see your account's limit:

```bash
aws lambda get-account-settings --region eu-central-1 --query AccountLimit
```

AWS keeps 100 of `ConcurrentExecutions` free of reservations. With `50` you therefore need a limit of at least 150, and more
if you also set `max_concurrency`. New accounts often have less. You can ask AWS for more in Service Quotas.

To switch shared data off, for example after a problem, set `data_max_concurrency = 0` and apply. AWS should then turn
away every request to the data Lambda. This is not tested.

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

3. See what would change. **Stop if Terraform wants to destroy or replace one of the two tables or the bucket:**

```bash
terraform -chdir=infra/terraform init && terraform -chdir=infra/terraform plan
```

4. Apply it, and open one app to check:

```bash
terraform -chdir=infra/terraform apply
```

If the changelog mentions new tools, each person refreshes the connector in Claude's settings. Apps stay online during an
upgrade, but opening one can show "Opening the app" for a short time. To go back, check out the earlier version and repeat
the steps, unless the changelog says that this is not possible.

**After this upgrade, going back is not supported.** Terraform would try to delete the table of shared data, and earlier
versions mark apps as erased without erasing their records.

## Recovering

What can be recovered:

| Lost | Can it be recovered? |
|---|---|
| An app deleted less than 23 days ago | Yes, with its shared data: **Bring back online** on the admin page |
| An older version of an app | Yes, by its owner through Claude, while it is among the newest 20 |
| The database of apps and access | Yes, to any second of the last 35 days, with the steps below |
| Shared data | **Not supported yet.** AWS keeps backups for 7 days, but there are no tested steps to restore them |
| A record of shared data that someone changed or deleted | **No.** There is no undo |
| App files erased by Aeppchen, or deleted in S3 | **No.** There is no second copy, so that erasing really erases |
| The Terraform state | Only from your own copy |

### Restoring the database

**These steps have not been tried on a real installation yet.** Try them in a test installation before you rely on them.

Restoring takes the whole installation back to that moment. Later changes to apps and access are lost: people removed since
then can open apps again until you remove them once more, and who can change shared data goes back too. Write down recent
changes from the log first.

Three warnings about shared data:

- **Do not restore the data table** (`aeppchen-data`). This is not supported yet. It would bring back records of apps that
  were erased since then, and nothing would erase them again.
- **Restoring the database does not bring back erased shared data.** If it brings back an app that was erased since that
  time, the app cannot save shared data any more. Its records and files are gone.
- **Apps created after that time disappear, but their shared data stays.** Their names are free again. Whoever uses such a
  name next can read and change that data, and nothing erases it. So before you tell people that Aeppchen is back, find these
  apps in the control plane's log (`create`). For each one, let its owner deploy it again under the same name, which brings
  its shared data back. If nobody needs it, create an app with that name yourself and choose **Delete now** on the admin page.

  This command helps to find them. It is not tested. The log is kept for 90 days, longer than the backups:

  ```bash
  aws logs tail /aws/lambda/aeppchen-control-plane --region eu-central-1 --since 35d --filter-pattern create
  ```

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
there. Anyone who can read that store or these parameters can open every app, and change shared data in the names of
others, so limit who has that access.

## Troubleshooting

| Problem | Likely cause |
|---|---|
| "Sign-in failed" with a message about `acct` | The optional claim is missing. See [the installation](install.md#1-register-the-app-in-entra-id) |
| "Sign-in failed" for everyone | The client secret is wrong or has expired, or its ID was stored instead of its value. Look for `ALERT login` in the log |
| Entra shows an error about the redirect URI | The `redirect_uri` output is missing in the app registration, or has the type **Single-page application** instead of **Web** |
| An app does not open right after the installation | DNS and CloudFront can take some minutes |
| Terraform cannot create the certificate | The hosted zone is in another account, or the domain does not point to it yet |
| Claude does not show new tools | Refresh the connector in Claude's settings |
| An app cannot save shared data | By default only the owner can change it. Read the [log of shared data](#the-log-of-shared-data) |
| Someone invited sees "No access" | The sign-in name differs from their email address. The page shows the right one. Or the invitation is older than 30 days |

## Testing shared data after deploying

**None of this has been tried on AWS yet.** The automated tests run against stand-ins. Do these tests in this order after
the installation or the upgrade. Use a test app that you own, with nothing important in it.

### 1. Save and delete

Open the app, and paste this into the browser's console:

```js
const url = "/_aeppchen/data/test/" + crypto.randomUUID();
const sha = async (t) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const body = JSON.stringify({ rev: 0, data: { hello: "world" } });
const put = async (hash) => fetch(url, { method: "PUT", body, headers: { "content-type": "application/json", ...(hash && { "x-amz-content-sha256": hash }) } });
const del = async () => fetch(url + "?rev=1", { method: "DELETE", headers: { "x-amz-content-sha256": await sha("") } });
for (const r of [await put(), await put(await sha(body)), await put(await sha(body)), await del()]) console.log(r.status, await r.text());
```

It prints four lines:

| Line | What it does | Expected |
|---|---|---|
| 1 | Save without the hash of the body | 403, from AWS |
| 2 | Save with the hash | 201 |
| 3 | The same again | 200 |
| 4 | Delete, with the hash of an empty body | 200. **Unverified:** AWS names the hash only for PUT and POST |

If line 2 or line 4 fails, shared data does not work fully. Report it. Never change the address of the data Lambda to
`NONE` to make it work: that opens it to everyone.

### 2. Other browsers

Run the same script in Safari and in Firefox. Expected: 201 on line 2. **Unverified:** that these browsers send the real
`Origin` although Aeppchen sends `no-referrer`.

Then try with a cookie for the parent domain that has a letter such as `é` in it. In the console, run
`document.cookie = "x=é; domain=example.com; path=/"` with your own parent domain, reload, and run the script again.
Expected: the same results. Remove the cookie with `document.cookie = "x=; domain=example.com; path=/; max-age=0"`.

### 3. The address of the data Lambda refuses everyone else

In the AWS console, open the Lambda `aeppchen-data` and copy its function URL. Then:

```bash
curl -i <function URL>
```

Expected: 403. **If not, [switch shared data off](#load) and report it.** Do not change the URL to `NONE`.

### 4. The permissions

Replace `111122223333` with your account number, and `eu-central-1` and the table names if yours differ. None of these
commands has been run yet.

First two commands that must answer `allowed`:

```bash
aws iam simulate-principal-policy --policy-source-arn arn:aws:iam::111122223333:role/aeppchen-data --action-names dynamodb:GetItem --resource-arns arn:aws:dynamodb:eu-central-1:111122223333:table/aeppchen --context-entries 'ContextKeyName=dynamodb:LeadingKeys,ContextKeyValues=APP#x,ContextKeyType=stringList' --query "EvaluationResults[].EvalDecision"
```

```bash
aws iam simulate-principal-policy --policy-source-arn arn:aws:iam::111122223333:role/aeppchen-control-plane --action-names dynamodb:Query --resource-arns arn:aws:dynamodb:eu-central-1:111122223333:table/aeppchen-data --context-entries ContextKeyName=dynamodb:Attributes,ContextKeyValues=pk,ContextKeyType=stringList ContextKeyName=dynamodb:Select,ContextKeyValues=SPECIFIC_ATTRIBUTES,ContextKeyType=string --query "EvaluationResults[].EvalDecision"
```

If one of these two does not answer `allowed`, a name in the commands is wrong and the others prove nothing.

Each of the following commands must answer only `implicitDeny`.

The data Lambda must not read people and their sign-ins:

```bash
aws iam simulate-principal-policy --policy-source-arn arn:aws:iam::111122223333:role/aeppchen-data --action-names dynamodb:GetItem --resource-arns arn:aws:dynamodb:eu-central-1:111122223333:table/aeppchen --context-entries 'ContextKeyName=dynamodb:LeadingKeys,ContextKeyValues=USER#x,ContextKeyType=stringList' --query "EvaluationResults[].EvalDecision"
```

The control plane must not read records:

```bash
aws iam simulate-principal-policy --policy-source-arn arn:aws:iam::111122223333:role/aeppchen-control-plane --action-names dynamodb:GetItem dynamodb:Query --resource-arns arn:aws:dynamodb:eu-central-1:111122223333:table/aeppchen-data --query "EvaluationResults[].EvalDecision"
```

```bash
aws iam simulate-principal-policy --policy-source-arn arn:aws:iam::111122223333:role/aeppchen-control-plane --action-names dynamodb:UpdateItem --resource-arns arn:aws:dynamodb:eu-central-1:111122223333:table/aeppchen-data --context-entries ContextKeyName=dynamodb:Attributes,ContextKeyValues=pk,ContextKeyType=stringList ContextKeyName=dynamodb:ReturnValues,ContextKeyValues=ALL_NEW,ContextKeyType=string --query "EvaluationResults[].EvalDecision"
```

```bash
aws iam simulate-principal-policy --policy-source-arn arn:aws:iam::111122223333:role/aeppchen-control-plane --action-names dynamodb:UpdateItem --resource-arns arn:aws:dynamodb:eu-central-1:111122223333:table/aeppchen-data --context-entries ContextKeyName=dynamodb:Attributes,ContextKeyValues=data,ContextKeyType=stringList --query "EvaluationResults[].EvalDecision"
```

```bash
aws iam simulate-principal-policy --policy-source-arn arn:aws:iam::111122223333:role/aeppchen-control-plane --action-names dynamodb:DeleteItem --resource-arns arn:aws:dynamodb:eu-central-1:111122223333:table/aeppchen-data --context-entries ContextKeyName=dynamodb:ReturnValues,ContextKeyValues=ALL_OLD,ContextKeyType=string --query "EvaluationResults[].EvalDecision"
```

This shows that the policies say what they should, for the values given by hand. It does not show which values DynamoDB
really sends. **Unverified:** that AWS applies these conditions as expected.

### 5. Errors are not shown again or to others

From another app's console, run `window.open` with the full address of `/_aeppchen/data/` of your test app. Expected: 403.
Then, at once, run `fetch("/_aeppchen/data/").then((r) => console.log(r.status))` in your test app. Expected: 200.
**Unverified:** the effect of the cache settings.

### 6. Access ends at once

Keep the test app open, take it offline, and run the script of test 1 again. Expected: 401. In the first seconds, line 1
can still say 403. Then bring the app back online and reload it.

### 7. Many saves at once

So that the request limits do not stop the test, **add** `requestsPerMinute = 1000` and `changesPerMinute = 1000` to your
`limits` and apply. Keep all other values in it: without them the defaults count, and the nightly job could erase older
versions of apps for good. Reload the test app, paste the `const sha` line of test 1, then:

```js
for (const n of [10, 30, 100]) {
  const statuses = await Promise.all(Array.from({ length: n }, async () => {
    const body = JSON.stringify({ rev: 0, data: {} });
    const headers = { "content-type": "application/json", "x-amz-content-sha256": await sha(body) };
    return (await fetch("/_aeppchen/data/test/" + crypto.randomUUID(), { method: "PUT", body, headers })).status;
  }));
  const count = (status) => statuses.filter((s) => s === status).length;
  console.log(n, "sent:", count(201), "saved,", count(503), "busy,", count(429), "turned away,", count(500), "failed");
}
```

Expected: no failed ones. Some can be busy when many save at once. With `data_max_concurrency = 50`, AWS can also turn some
of the 100 away, and the email `aeppchen-data-throttled` can come. Write down the numbers, because we do not know them yet.
Then remove the two values, or put your own back, and apply.

### 8. Erasing

The test app now holds records. On the admin page, choose **Delete now** for it. Expected: the page says it was erased
within 10 minutes, and no `aeppchen-job-failing` email arrives. **Unverified:** that the control plane can erase although
it may only read the keys of records.

Tests 1 and 2 also show that the check in front of the apps works with PUT and DELETE in CloudFront. If you change that
check yourself, test it with `aws cloudfront test-function` before you apply.

## Removing it

With `allow_destroy = true`, this deletes every app and all shared data:

```bash
terraform -chdir=infra/terraform destroy
```

Then delete the secrets, which Terraform does not manage:

```bash
aws ssm delete-parameters --region eu-central-1 --names /aeppchen/oidc-client-secret /aeppchen/signing-secret /aeppchen/viewer-secret
```

AWS keeps a backup of a deleted table with point-in-time recovery for 35 days, also of the shared data table, whose other
backups last only 7 days. This comes from AWS's documentation, and we have not tested it. Do not tell people that their
data is gone before then.
