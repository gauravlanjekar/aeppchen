# For security teams

What Aeppchen stores, who can reach it, and what it cannot prevent. There has been **no independent security review yet**.

## In short

- It runs in your own AWS account. The project's maintainers get no data and have no access.
- People sign in with your company login. Aeppchen stores no passwords.
- Apps are private until their owner shares them. Admins cannot open private apps through Aeppchen.
- Two addresses are public on the internet, and both require sign-in: the apps, and the control plane, which Claude must reach.
  The Lambda for shared data has an address of its own too, which AWS should refuse to everyone except this installation
  (not tested yet).
- Apps can save [shared data](#shared-data). Everyone who can open an app can read all of it.

## Where data is

| Data | Where | Kept for |
|---|---|---|
| App files, all versions | S3 | The newest 20 published versions and the live one. Deleted apps: 23 days |
| Copies of app files | CloudFront, at locations in North America, Europe and Israel | About a day |
| App names, owners, invited people, history of changes | DynamoDB | Until deleted by hand. History stays after an app is erased |
| Shared data of apps, with the sign-in name and user ID of who created and last changed each record | A second DynamoDB table | Until someone deletes the record, or the app is erased, 23 days after deleting it |
| Counts of requests for shared data, with app and user ID | The same table | Minutes. AWS can take days to remove them |
| Copies that owners download | S3, not reachable through CloudFront. The download link works for 5 minutes, for anyone who has it | About a day |
| Backups of apps, access and history | DynamoDB | 35 days |
| Backups of shared data and request counts | DynamoDB | 7 days |
| Sign-ins from Claude, with the login provider's refresh token, encrypted with a KMS key | DynamoDB | 7 days |
| Who opened which app and who changed what, including the collection and ID of records of shared data | CloudWatch Logs | 90 days |
| Secrets, encrypted with the same KMS key | Parameter Store. One also in the CloudFront key-value store | Until replaced |

**Personal data:** names used for sign-in, user IDs, and which app someone opened and when. Apps and their shared data can
contain more. The session cookie, and the link that starts a session, contain sign-in name and user ID. They are signed,
not encrypted, so they can be read.

**After deleting an app:**

| Gone about 30 days after deleting | Stays longer |
|---|---|
| Shared data, including who changed it. It is erased after 23 days, and its backups end 7 days later | App name, owner, invited people and history: kept in the database, and 35 days in its backups |
| App files. There is no backup. CloudFront holds copies for about a day after erasing | **File names:** erased after 23 days, but up to 35 more days in the database backups |
| | Log lines (person, app, collection, record ID): 90 days |
| | Request counts (app and user ID): AWS can take days to remove them, plus 7 days in backups |

The content of a single record of shared data that someone deletes, and the names in it, are gone from the table at once,
and from backups after 7 days. Its collection and ID stay for a day or a few. Deleting has no undo. **Names stay in records when a person leaves the company.**

If you remove the whole installation, AWS keeps a backup of each deleted table for 35 days, also of shared data.

**Claude:** the content of apps passes through Claude when it builds or changes them. That is covered by your agreement with
Anthropic, not by Aeppchen.

## Who can do what

| | Can | Cannot |
|---|---|---|
| Employee | Create apps, manage their own | See or change other people's apps. They can change an app's shared data only if its owner allows everyone |
| Guest of the directory | Open apps they are invited to by name | Create apps, open apps shared with the whole company |
| Aeppchen admin | See names, owners and history, take offline, delete, change the owner | Open private apps |
| AWS administrator of the account | **Everything**, including reading all files and changing the code | |

An admin could make a colleague the owner of an app, who could then open it. The history records this. After a change of
owner, only the new owner can change shared data, until they decide otherwise.

Limit who can use the AWS account. A separate account for Aeppchen makes that easier.

## Shared data

- **Reading:** everyone who can open an app can read all of its shared data, including what the page does not show, and can
  see who created and last changed each record.
- **Changing:** only the owner, unless the owner allows everyone who can open the app. That includes invited guests and
  people invited later. Allowing it needs the owner's own click on a page of Aeppchen. Going back to "only the owner" does
  not, and applies to the next request.
- Apps bring no server code and no database queries. One Lambda and one table serve all apps. Apps are kept apart by that
  code, not by separate permissions.

## How access is checked

- Each app has its own address, so the browser keeps apps apart.
- CloudFront checks a signed session on every request. Sessions last at most one hour. Changing who may open an app ends all
  of its sessions within seconds.
- The control plane checks on every call from Claude that the sign-in is still valid. It asks the login provider again each
  time Claude renews its access, about once an hour.
- When an account is disabled, access ends within about an hour. Claude's access can be ended at once
  [with a command](operations.md#removing-a-person), but not what is open in the browser.
- **Shared data is checked twice.** CloudFront checks the session, and then the data Lambda checks it again. **This second
  check is the real boundary.** It takes the app's name from the signed cookie, never from the request. It also reads the
  app's current state on every request, so a change of access applies to the next one. A save that was already under way can
  still be stored up to 2 seconds after access ended.
- To save or delete, the request's `Origin` must be the app's own address, so another app cannot write in a person's name.
- As a second layer, AWS lets only this installation's CloudFront call the data Lambda. Roles in the same AWS account that
  may invoke functions are an exception, and the session check still stops them. **This is not tested on AWS yet.**
- A person whose account is disabled can read, change and delete shared data until their session ends, up to an hour.
  Taking the app offline, or changing who can open it, ends it at once.
- MFA and rules about devices or locations are up to your login provider. In Entra ID, Conditional Access applies to the app
  registration.

## AWS permissions

There are two Lambda functions. The role of the control plane can only:

- read, write, list and delete apps and their exports in Aeppchen's own bucket
- read and write its own table, but not delete it
- erase shared data: list the keys of records, delete records and update the counters. It cannot read what is in a record
  (not tested on AWS yet)
- read its own secrets, and write the two it makes itself
- use its own KMS key
- read and write its own key-value store in CloudFront
- write its own logs

The role of the data Lambda can only:

- read the database entries of apps (name, owner, invited people, versions and history), not those of people and their
  sign-ins
- read, write and list the table of shared data. It can overwrite records, but not remove them or scan the table
- read one secret, the one that signs sessions, and use the KMS key only to decrypt that secret, so not the login
  provider's tokens
- write its own logs

These limits guard against mistakes in the code, not against someone who takes over a Lambda. Both can read the secret that
signs sessions, and with it open every app, including its shared data.

The exact lists are in [`main.tf`](../infra/terraform/main.tf) and [`data.tf`](../infra/terraform/data.tf). Whoever runs Terraform needs far more: they create IAM roles, S3
buckets, CloudFront distributions, certificates and DNS records.

## What it cannot prevent

- **An author who wants to leak data.** Apps cannot call other sites, but they can send a visitor to another address with data
  in it. Common code for that gives a warning, which can be avoided on purpose.
- **Misleading apps.** An employee can build a page that asks for passwords. Tell people that real logins never happen under
  the apps address. Admins can take such an app offline.
- **Mistakes by Claude,** such as wrong numbers. Nothing checks the content of apps.
- **Hidden instructions.** Text in a document can try to make Claude do something with the user's apps. Sharing with the whole
  company, and letting everyone change shared data, therefore need the owner's own click. Inviting a person by name does not.
  **If everyone may change the data, a person invited this way can change and delete all of it, without another click.**
- **Who wrote what.** `createdBy` does not vouch for a record's content: a change replaces everything and keeps `createdBy`.
  Only `changedBy` belongs to what is there now. Both say whose session saved it, not that the person meant it, because the
  app's own code saves in their name.
- **Scripts in records.** If an app puts the text of a record into the page as HTML, a script in it runs for everyone who
  opens the app, in their name. It stays after the owner has set changes back to "only the owner". Other apps are not
  reachable. The service cannot prevent this, and there is no helper code yet that avoids it. Apps must insert values as
  text.
- **Being signed in as someone else.** A person can send a colleague the last link of their own sign-in, within 60 seconds.
  The colleague then uses the app under the sender's name, and what they save is recorded as the sender's. The reverse,
  writing as the colleague, is not possible. A fix is planned.
- **Lost data.** A record that was changed or deleted cannot be brought back, and restoring shared data is not supported yet.
- **Too much load.** Without a limit on the data Lambda, an app that sends very many requests can stop sign-ins for
  everyone. See [Load](operations.md#load).
- **Problems on other company sites,** if apps use a subdomain of the company domain. See
  [Choosing the domain](install.md#choosing-the-domain).

Requests without a session are refused in front of the apps. There is no limit on requests from the internet beyond what
AWS does by default, and the request limits of shared data do not limit load. You can add AWS WAF to the CloudFront
distribution yourself. If you switch on logs of CloudFront or of AWS WAF, leave out the query parameter `t` and the
cookie `__Host-aeppchen`: logged, they show sign-in names and user IDs, and can be used to sign in while they last.

## Checks before a pilot

- [ ] Use a separate AWS account, and limit who can use it
- [ ] Decide which kinds of data may be stored, and tell people
- [ ] In Entra ID, require MFA and decide who may sign in
- [ ] Disable a test user, and check that their access ends
- [ ] Try the [recovery](operations.md#recovering) once
- [ ] Run the [tests of shared data](operations.md#testing-shared-data-after-deploying), and set `data_max_concurrency`
- [ ] Get the code reviewed before storing confidential data
