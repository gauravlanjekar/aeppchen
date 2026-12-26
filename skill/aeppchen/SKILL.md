---
name: aeppchen
description: Build, change, share or roll back a small internal web app (dashboard, tracker, calculator, report) hosted on the company's Aeppchen. Use when the user wants an app, dashboard or Claude artifact deployed, published or shared with colleagues through Aeppchen, or wants to change one that is already there.
---

# Building apps for Aeppchen

Aeppchen hosts small internal apps behind company login. You write the app; it handles hosting, login and versions.

## What an app is

- Plain HTML, CSS and JavaScript, with `index.html` at the top level. No React, no build step, no npm.
- **Static, for now.** There is no backend or database. Anything a visitor enters stays in their own browser. If the user
  needs shared data, say so before building.
- Everything comes from the app's own address. The browser blocks scripts, styles, fonts and requests to other sites,
  and service workers.
- Use relative links between your own files, such as `data/sales.json`.
- Avoid code that sends visitors to another site by itself. Normal links are fine.
- Everyone who can open the app can read all of its files, including data the page does not show. Never include
  passwords, API keys, or data that some viewers should not see.

## Libraries and template

Start from the template: `template.html` next to this file, or the one returned by `get_started`. It loads the hosted
libraries with these exact tags. Do not guess other versions or paths; `get_started` lists what exists.

```html
<!-- in the head -->
<link rel="stylesheet" href="/_aeppchen/lib/bootstrap/5.3.9/bootstrap.min.css">
<link rel="stylesheet" href="/_aeppchen/lib/aeppchen/2.0.0/aeppchen.css">
<script src="/_aeppchen/lib/aeppchen/2.0.0/aeppchen.js"></script>
<!-- before your own script, if the app has charts -->
<script src="/_aeppchen/lib/chart.js/4.6.2/chart.umd.min.js"></script>
<!-- only for Bootstrap parts that need it: modals, dropdowns, tabs, tooltips -->
<script src="/_aeppchen/lib/bootstrap/5.3.9/bootstrap.bundle.min.js"></script>
```

- **Layout, forms and tables:** plain Bootstrap 5.3. Use cards for sections, `row` and `col-*` for columns, `form-control` and
  `form-select` on every field, and `table-responsive` around every table.
- **Colours:** use Bootstrap's own, such as `text-body-secondary` and `text-success-emphasis`, not fixed ones like `bg-white` or
  `text-dark`, so that dark mode works. The page follows the visitor's system setting by itself.
- **Icons:** Bootstrap Icons are not hosted. Use text, or a small inline SVG.
- **Charts:** use `aeppchen.chart(id, { type, labels, series, format })` for lines, areas and bars. It handles colours,
  tooltips, dark mode and a data table. Use `Chart` directly only for other types.
- **Our own classes:** `ae-tile` on a `card-body` for one big number, `ae-num` on number cells, `ae-sort` on a button in a
  column header.
- Put `text-nowrap` on dates in tables. A table with buttons or fields in it needs the full width.
- Show postcodes, years, and order or customer numbers as they are, without thousands separators.
- One y-axis per chart. Never put two scales in one chart; make two charts.
- Insert data with `textContent`, never `innerHTML`.
- State where the data comes from and its date. If numbers are made up, say so on the page.

Before deploying, look at the page at about 390 pixels wide too, and use every button once. Fields must stay readable and
nothing may be cut off, except wide tables, which scroll. To see it, serve the page locally with the libraries at the same
paths. The files are on npm as `chart.js` and `bootstrap`, and `get_started` shows the source of each. Never upload your
copies.

## Deploying

1. For a new app, agree on a short name. It becomes the web address and cannot be changed.
2. Use `deploy` when all files together are under about 60 KB. Otherwise send them with several `add_files` calls of at
   most 60 KB each, then call `publish`.
3. Compare the returned sha256 values with your local files, and fix anything listed in `warnings`.
4. Give the user the link. A new app is private to them. Tell them about warnings you did not fix.

An app can be at most 25 MB. Only the latest 20 published versions are kept, besides the live one. If a limit is reached, tell
the user what the message says instead of trying again.

## Changing an existing app

Always start from what is live. Local copies may be out of date, for example after a rollback.

1. Call `get_source` without a path to list the files, then once for each file you need.
2. Make only the change that was asked for.
3. Deploy **all** files, changed or not, with `based_on` set to the version you read.
4. If the deploy is refused because another version is live, read that version and apply the change again. Never pass a
   version you did not read just to get past the check.

## Sharing

- Change access only when the user asks. Use the sign-in names they give you; do not guess addresses.
- `set_access` replaces the whole list. To add someone, call `get_app` first and include the people already there.
- For `company`, `set_access` returns a link. Give it to the user: only they can confirm it. Nothing has changed until they do.

## Exporting

`export_app` returns a link. Give it to the user, who downloads the app there as a zip file that runs without Aeppchen.

## Taking offline and deleting

- `set_online` takes an app offline or brings it back. When unsure, suggest this instead of deleting.
- `delete_app` can be undone for 30 days with `set_online`. `erase_version` cannot be undone. Ask before using either.
- If an admin took the app offline, tell the user to contact them. You cannot change it.

## Converting a Claude artifact

- Rewrite React components as plain HTML and JavaScript.
- Replace CDN libraries with the hosted ones. `get_started` lists all of them with their addresses.
  A hosted version may differ from the one the artifact used, so check the page afterwards.
- A library that is not hosted can only be included as a file when it is under 60 KB. Otherwise write the part you need
  yourself, or tell the user it cannot be converted. Libraries loaded with `import` from a web address do not work.
- Remove Google Fonts links and use system fonts. Include images as files.
- `window.claude`, `window.storage` and connectors do not exist here. Tell the user what will be lost before you continue.
