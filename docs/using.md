# Using Aeppchen

Aeppchen puts small apps you build with Claude on a company address, behind the company login. This page is for the people
who build and open apps. Send it to your colleagues, with the connector address filled in.

## Connect Claude, once

1. In Claude, open **Settings**, then **Connectors**, and add a custom connector with this address: `<connector address>`
2. Sign in with your company account and choose **Allow**.

You sign in again every 7 days.

## What you can ask for

- "Build a dashboard from this spreadsheet and deploy it to Aeppchen as `team-budget`."
- "Deploy this artifact to Aeppchen."
- "Change the title of `team-budget` and add a filter for the year."
- "Go back to the version from yesterday."
- "Share `team-budget` with asha@example.com."
- "Who can open `team-budget`?"
- "Take `team-budget` offline."
- "Export `team-budget`." You get a link to download it as a zip file, which runs without Aeppchen.

Always look at an app yourself before you share it. Claude can make mistakes in numbers and text.

## Who can see an app

- A new app is **private**: only you can open it.
- You can invite people by their sign-in name. They must open it within 30 days, or you have to invite them again.
- Opening it to the **whole company** needs your own click: Claude gives you a link where you confirm it.
- **Everyone who can open an app can read all of its data**, including data the page does not show.
- Admins see the name, owner and history of every app, but cannot open yours unless you share it with them.

## Shared data

Aeppchen can now store data that an app shares between everyone who opens it. This is a first step: **Claude does not know
yet how to build apps that use it**, and there is no starter app. So an app that you build with Claude today does not share
data.

For an app that does use it:

- Everyone who can open the app can read all of its shared data, and can see who created and last changed each record.
- Only you, the owner, can change it at first. Ask "Who can change the data of `team-budget`?" to see the setting.
- You can ask to let everyone who can open the app change and delete it, including people you invite later. Claude gives
  you a link, and you confirm it with your own click. Changes and deletions cannot be undone.
- You can go back to "only me" at any time, without a click.

## Before you put data in an app

- Follow your company's rules for where data may be stored. Claude sees the data when it builds the app.
- Never include passwords or keys.
- What visitors type into an app stays in their own browser, unless the app uses [shared data](#shared-data). What stays in
  the browser is not seen by other people and is not backed up.
- A downloaded copy of an app does not include its shared data.

## Deleting

- "Delete `team-budget`" takes it offline at once and erases it after 23 days, with its shared data. Until then, you can bring it back.
- Published something by mistake? Ask Claude to deploy a corrected version, and then to **erase** the old one. That cannot be
  undone. To erase a whole app at once, ask an admin.

## When something does not work

| You see | What to do |
|---|---|
| "No access" | Ask the owner to invite you, with exactly the sign-in name shown on the page |
| "This app was taken offline by an admin" | Contact your admins |
| Claude does not know Aeppchen | Check in Claude's settings that the connector is connected and switched on in the chat |
| "Sign-in failed" | Try again. If it keeps happening, tell your admins |
| Claude says a limit is reached | Do what the message says, or ask an admin |
