# Changelog

## Unreleased

- Shared data, the first part: a data service that stores records for each app, in a new table and a new Lambda. There is no
  helper code, starter app or instructions for Claude yet, and no export or restore of this data
- A new tool, `set_data_access`: who can change an app's shared data, only the owner (the default) or everyone who can open it
- A deleted app is now erased after 23 days instead of 30. With backups, its shared data is gone about 30 days after deleting.
  Apps that are already deleted keep the date they were shown
- New email alerts for shared data and for throttled requests, and further cost emails at 3 and 10 times `alert_monthly_usd`
- New settings: `data_max_concurrency`, `alert_data_requests_per_hour`, and five new keys in `limits`

When you [upgrade](docs/operations.md#upgrading):

- Build and apply Terraform
- People are signed in to apps again once, usually without noticing
- Refresh the connector in Claude's settings to get the new tool
- Set `data_max_concurrency`, see [Load](docs/operations.md#load). Installations of more than a few hundred people also raise
  `alert_monthly_usd` and `alert_data_requests_per_hour`
- [Test shared data](docs/operations.md#testing-shared-data-after-deploying). It has not been tried on AWS yet
- **After this upgrade, going back is not supported.** Terraform would try to delete the table of shared data, and earlier
  versions mark apps as erased without erasing their records

## 0.1.0 (December 2026)

The first version for test installations.

- Deploy, change, roll back and share plain HTML apps from Claude
- Company login with Microsoft Entra ID, and access for named people or the whole company
- Admin page: list apps, take them offline, delete them, change owners, see their history
- Limits and a nightly clean-up
- Email alerts for failures, an expiring client secret and costs
- Export: download an app that runs without Aeppchen
- Hosted libraries: Bootstrap, Chart.js and aeppchen
