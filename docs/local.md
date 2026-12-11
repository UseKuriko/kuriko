# Trying Kuriko locally

`npm run try` runs Kuriko on your computer with a made-up company already set up: six people in different teams, a database and a CRM full of made-up data, and rules for who sees what. You can build real tools against it with Claude, and sign in as different people to see what each one gets.

Nothing here is real or leaves your machine, apart from an [anonymous report](telemetry.md#trying-kuriko-locally-npm-run-try) of how far you got (`KURIKO_TELEMETRY=off` turns it off).

- [Start it](#start-it)
- [Sign in as different people](#sign-in-as-different-people)
- [The people](#the-people)
- [The data](#the-data)
- [Add people or change their teams](#add-people-or-change-their-teams)
- [Starting again](#starting-again)

## Start it

You need Node 22.18 or newer, and Docker running.

```bash
git clone https://github.com/UseKuriko/kuriko && cd kuriko
npm ci
npm run try
```

When it says Kuriko is running:

1. Open http://localhost:3000, choose **Continue with SSO**, and pick **Dan**.
2. Connect Claude Code:
   ```bash
   claude mcp add --transport http kuriko-local http://localhost:3939/mcp
   ```
   then run `/mcp` in Claude Code and sign in as Dan.
3. Ask Claude for a tool. `npm run try` prints a prompt for a revenue forecast from the demo database's deals. Or try one of these:
   - "A tool to work through my CRM contacts: filter by stage, and update a contact's stage and when I last contacted them."
   - "A support dashboard from the demo database's tickets: open tickets by priority and area, and how long solved ones took."
   - "An invoice tracker that shows what's overdue and by how much." Dan can't see invoices, so build this one as Tariq, then share it and open it as Lena.

Claude deploys a preview first. Ask for changes, then ask it to publish the tool, and open it from http://localhost:3000.

Ctrl-C stops Kuriko. `npm run dev:down` also stops Keycloak, Postgres and the Demo CRM.

## Sign in as different people

Each person sees only what their teams allow, so the same tool shows different data to different people. To switch:

1. In Kuriko, open the menu at the top right and choose **Sign out**.
2. Choose **Continue with SSO**.
3. Pick someone else.

The sign-in page lists everyone, and one click signs in as them. It's the local identity provider's own sign-in page (Keycloak), so signing in works just as it does with a real one. Every password is `password`, if you'd rather type.

Claude Code stays signed in as whoever it signed in as. To build as someone else, sign out of Kuriko in the browser first, then in Claude Code run `/mcp`, choose `kuriko-local`, clear its sign-in and sign in again.

**Things to try:**
- Share a deals tool with everyone, sign in as **Tariq** and approve the share in **Admin → Reviews** (sharing with everyone waits for an admin review before others can open it), then open it as **Lena** (finance). She sees the customers' emails that Dan sees as `•••`.
- Open the same tool as **Priya** (support). Her teams don't cover deals, so she can't open it at all.
- Build a CRM contacts tool as Dan, then open it as **Sam**. Each of them can change only the contacts they own. **Maya** (ops) can change anyone's.
- Sign in as **Tariq** and open **Admin**: who has which access, the data sources and their rules, every tool, and recent activity from the audit log.

## The people

| Person | Teams | Builds tools? | What they see |
| --- | --- | --- | --- |
| **Dan** (`dan`) | Sales | Yes | Deals, with customers' emails masked. CRM contacts and companies; changes only his own contacts. |
| **Maya** (`maya`) | Sales, marketing, ops | Yes | Deals (emails masked), campaigns, GitHub. Changes any CRM contact. |
| **Tariq** (`tariq`) | Every team | Yes, and is an admin | Everything, emails shown, and the Admin pages. |
| **Sam** (`sam`) | Sales | No: opens tools others share | The same data as Dan. Changes only his own contacts. |
| **Priya** (`priya`) | Support | No | Tickets, CRM contacts and companies. |
| **Lena** (`lena`) | Finance | No | Invoices, and deals with emails shown. CRM companies only. |

Every password is `password`.

What each team gets, as set in the dev policy (`dev/seed.sql`, which is what `policy.yaml` sets in a real install):

| Team (Keycloak group) | Gets |
| --- | --- |
| `kuriko-builders` | Can build tools (the Builder role) |
| `kuriko-admins` | Kuriko admin |
| `sales-team` | Deals (customers' emails masked). CRM contacts and companies; adds, changes and removes only the contacts they own. |
| `finance-team` | Deals and invoices. CRM companies. |
| `support-team` | Tickets. CRM contacts and companies. GitHub issues. |
| `ops-team` | Changes any CRM contact. GitHub repos and issues. |
| `marketing-team` | Campaigns |
| `people-ops` | Nothing yet |

## The data

**Demo database** (Postgres, read-only to Kuriko):

| Table | What's in it |
| --- | --- |
| `deals` | 240 deals: won and lost ones over the last year, open ones closing over the next six months. Each has a company, stage, amount, customer contact, owner and dates. |
| `tickets` | About 180 support tickets from the last 90 days, with priority, area, assignee, and when each was opened and solved. |
| `invoices` | About 120 invoices for won deals, with when each was issued, due and paid. Some are overdue. |
| `campaigns` | 30 marketing campaigns, past, live and planned, with budget, spend and leads. |

Dates are relative to the day Postgres started, so there's always a current pipeline.

**Demo CRM** (an API, like HubSpot's): 240 contacts and the 40 companies they work at, the same companies as in the deals. Tools can add, change and remove contacts, so it shows how Kuriko handles writing to an API: the CRM's API key stays with Kuriko, and a person can change a contact only if their teams' rules allow it, both before and after the change. To watch the requests Kuriko makes to it, run `docker compose logs -f demo-crm`.

Changes to the CRM last until its container is replaced (see [Starting again](#starting-again)).

**GitHub** is set up as a source each person connects to with their own GitHub account. It needs a GitHub OAuth app of your own first: the steps are in `dev/seed.sql`.

## Add people or change their teams

The people and teams live in Keycloak, which stands in for your company's identity provider (Google Workspace, Okta, Entra ID).

1. Open http://localhost:8080/admin and sign in as `admin` / `admin`.
2. Top left, switch the realm from **Keycloak** (`master`) to **Your company IdP** (`kuriko`).
3. **Users → Add user**: give them a username and an email ending in `@kuriko.test`, and set **Email verified** on. Under **Join groups**, pick their teams from [the table above](#the-people).
4. In the user's **Credentials** tab, **Set password**, with **Temporary** off.
5. To change someone's teams, open them and use the **Groups** tab.

Changes take effect the next time that person signs in to Kuriko. Someone already signed in keeps their old teams until they sign out and back in.

People you add in the console don't appear on the one-click list; type their username and password instead. They last until the Keycloak container is replaced (see below). To keep someone for good, add them to `dev/keycloak/kuriko-realm.json`. To make them a one-click person too, add them to `dev/keycloak-theme/kuriko-local/login/resources/js/personas.js`.

## Starting again

| Command | What it does |
| --- | --- |
| Ctrl-C | Stops Kuriko (the web app and gateway). The rest keeps running and keeps its data. |
| `npm run dev:down` | Stops everything, and deletes what's in Keycloak, Postgres and the Demo CRM: tools, people you added, changes to data. |
| `npm run try` | Starts again. After `dev:down`, everything is back as it started. |
| `npm run dev:reset` | `dev:down` then a fresh start of Keycloak, Postgres and the Demo CRM, in one command. |

Tools you've deployed are kept in `~/.kuriko/local-cloud`, and their containers keep running until `dev:down`.

**After pulling a newer Kuriko**, run `npm run dev:reset` once. Keycloak and Postgres load their people and data only when their containers are created, so a stack that's still running keeps the old ones.

## Something not working?

- **"Something is already listening on :3000"**: another copy of Kuriko (or something else) is using the port. Stop it, or Ctrl-C the other `npm run try`.
- **Docker isn't running**: start Docker Desktop and run `npm run try` again.
- **The first tool takes a while to build**: the first build downloads Node's Docker image. Later ones are quicker.
- **Signed in as the wrong person**: sign out at the top right first. Kuriko then asks Keycloak to show its sign-in page instead of signing you straight back in.

This is for trying Kuriko on your own computer. To run it for your company, see [Self-host](../README.md#three-ways-in).
