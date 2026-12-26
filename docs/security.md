# For security teams

What Aeppchen stores, who can reach it, and what it cannot prevent. There has been **no independent security review yet**.

## In short

- It runs in your own AWS account. The project's maintainers get no data and have no access.
- People sign in with your company login. Aeppchen stores no passwords.
- Apps are private until their owner shares them. Admins cannot open private apps through Aeppchen.
- Two addresses are public on the internet, and both require sign-in: the apps, and the control plane, which Claude must reach.

## Where data is

| Data | Where | Kept for |
|---|---|---|
| App files, all versions | S3 | The newest 20 published versions and the live one. Deleted apps: 30 days |
| Copies of app files | CloudFront, at locations in North America, Europe and Israel | About a day |
| App names, owners, invited people, history of changes | DynamoDB | Until deleted by hand. History stays after an app is erased |
| Copies that owners download | S3, not reachable through CloudFront. The download link works for 5 minutes, for anyone who has it | About a day |
| Database backups | DynamoDB | 35 days |
| Sign-ins from Claude, with the login provider's refresh token, encrypted with a KMS key | DynamoDB | 7 days |
| Who opened which app and who changed what | CloudWatch Logs | 90 days |
| Secrets, encrypted with the same KMS key | Parameter Store. One also in the CloudFront key-value store | Until replaced |

**Personal data:** names used for sign-in, user IDs, and which app someone opened and when. Apps can contain more.

**Claude:** the content of apps passes through Claude when it builds or changes them. That is covered by your agreement with
Anthropic, not by Aeppchen.

## Who can do what

| | Can | Cannot |
|---|---|---|
| Employee | Create apps, manage their own | See or change other people's apps |
| Guest of the directory | Open apps they are invited to by name | Create apps, open apps shared with the whole company |
| Aeppchen admin | See names, owners and history, take offline, delete, change the owner | Open private apps |
| AWS administrator of the account | **Everything**, including reading all files and changing the code | |

An admin could make a colleague the owner of an app, who could then open it. The history records this.

Limit who can use the AWS account. A separate account for Aeppchen makes that easier.

## How access is checked

- Each app has its own address, so the browser keeps apps apart.
- CloudFront checks a signed session on every request. Sessions last at most one hour. Changing who may open an app ends all
  of its sessions within seconds.
- The control plane checks on every call from Claude that the sign-in is still valid. It asks the login provider again each
  time Claude renews its access, about once an hour.
- When an account is disabled, access ends within about an hour, or at once [with a command](operations.md#removing-a-person).
- MFA and rules about devices or locations are up to your login provider. In Entra ID, Conditional Access applies to the app
  registration.

## AWS permissions

The control plane is one Lambda function. Its role can only:

- read, write, list and delete apps and their exports in Aeppchen's own bucket
- read and write its own table, but not delete it
- read its own secrets, and write the two it makes itself
- use its own KMS key
- read and write its own key-value store in CloudFront
- write its own logs

The exact list is in [`main.tf`](../infra/terraform/main.tf). Whoever runs Terraform needs far more: they create IAM roles, S3
buckets, CloudFront distributions, certificates and DNS records.

## What it cannot prevent

- **An author who wants to leak data.** Apps cannot call other sites, but they can send a visitor to another address with data
  in it. Common code for that gives a warning, which can be avoided on purpose.
- **Misleading apps.** An employee can build a page that asks for passwords. Tell people that real logins never happen under
  the apps address. Admins can take such an app offline.
- **Mistakes by Claude,** such as wrong numbers. Nothing checks the content of apps.
- **Hidden instructions.** Text in a document can try to make Claude do something with the user's apps. Sharing with the whole
  company therefore needs the owner's own click. Inviting a person by name does not.
- **Problems on other company sites,** if apps use a subdomain of the company domain. See
  [Choosing the domain](install.md#choosing-the-domain).

There is no limit on requests from the internet beyond what AWS does by default. You can add AWS WAF to the CloudFront
distribution yourself.

## Checks before a pilot

- [ ] Use a separate AWS account, and limit who can use it
- [ ] Decide which kinds of data may be stored, and tell people
- [ ] In Entra ID, require MFA and decide who may sign in
- [ ] Disable a test user, and check that their access ends
- [ ] Try the [recovery](operations.md#recovering) once
- [ ] Get the code reviewed before storing confidential data
