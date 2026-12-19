# Managed installs: Kuriko runs it for the customer

> [!NOTE]
> **No longer offered.** `kuriko install` shows Managed by Kuriko greyed out. This page is kept for any install set up before it closed: the commands below still work on one.

A managed install is the same install as `kuriko install`, in a Google Cloud project that Kuriko
owns instead of one the customer owns. Each customer gets their own project, with their own
database, KMS key, Secret Manager, service accounts and services. The only thing customers share is
Kuriko's images. Nothing in the code is shared across customers at runtime, so there are no tenant
IDs and no row-level separation to get wrong.

**It's the same product.** A managed install runs the same images at the same version as any
other. Tools, sharing with people and teams, Claude's connection and what it can do, `policy.yaml`,
reviews, analytics and the `kuriko` commands all work the same way. Nothing in the code checks
whether an install is managed to turn a feature on or off. What differs is who operates the cloud
project, and the operational gaps under "Not yet".

The customer needs no Google Cloud bill. There are two ways to set one up:

- **Self-serve.** Google Workspace customers run `kuriko install` and choose **Managed by Kuriko**,
  with an access key from Kuriko. Their gcloud proves who they are and does what only their admin
  can: the Google OAuth client (in a small project in their own organization), the groups, and
  Groups Reader. Kuriko's provisioner builds the install. No Kuriko operator
  is involved.
- **By an operator.** Kuriko's operators run `kuriko managed` for anyone, including Okta, Entra and
  other OIDC customers. The customer's IT follows a setup sheet. This is described below.

## What the customer gets, and what changes for them

| | Their cloud (`kuriko install`) | Managed (`kuriko managed`) |
| --- | --- | --- |
| Where it runs | Their Google Cloud project | A Kuriko project used only for them |
| Who operates it | Their team | Kuriko's operators |
| Service keys and per-person tokens | Their Secret Manager and KMS key | The same, in their dedicated project, run by Kuriko |
| Reaching their data | Inside their network | Over the internet, from Kuriko's project (see "Not yet") |
| Sign-in | Google Workspace | Google Workspace (self-serve or operator); Okta, Entra, other OIDC (operator) |
| Features, version, commands | All of them | The same |
| Changing access | `policy.yaml`, `kuriko policy plan` / `apply` | The same, from the customer's installs repo |
| Upgrades | `kuriko upgrade`, when the team chooses | Kuriko moves them (by hand for now: see "Not yet") |

The rules in the README still hold inside each project:

- Only the gateway can read credentials. IAM enforces this per project.
- Identity only comes from a verified token.
- Deny by default.
- Deploys are revisions.

Rule 2 now means "the customer's own Secret Manager and KMS key, in a project nobody else uses, run
by Kuriko". Say so plainly when selling it. A customer who needs the keys in their own cloud wants
`kuriko install`, or a customer-managed key (see "Not yet").

## Self-serve (Google Workspace)

What the customer needs:

- A Kuriko access key.
- gcloud, signed in as a Google Workspace admin who can create projects in their Google Cloud
  organization and assign admin roles (Groups Reader). A Workspace that has never used Google
  Cloud may have no organization yet: signing in to https://console.cloud.google.com once as a
  super admin creates it.
- Node 22.18 or newer.
- Data sources reachable from the internet. There's no private network path yet.

Kuriko's side is only to issue them an access key. Each one makes one install.

When it's done, the install has a folder in the customer's installs repo, like any install:
`kuriko.json` (which install, and where Kuriko's provisioner is; no secrets) and `policy.yaml`. They
change access the same way as everyone else: edit `policy.yaml` (or ask a coding agent to), run
`kuriko policy plan`, review, then `kuriko policy apply`, and commit the file. `policy.yaml` covers
company data and who builds; who can open each tool is its owner's choice, in the tool's Share panel.

- **`kuriko secret set <name>`** stores a data source's credential in the install's Secret Manager.
- **`kuriko person remove`** works the same way.
- **`kuriko policy pull`** gets the file the install has applied.

These commands go through the provisioner as tasks. Any of the install's Kuriko admins can run them,
not only whoever holds the access key: the worker checks the asker is in a group the applied
`policy.yaml` makes Admin, live with Google, before it runs anything. It also never takes the CLI's
word for a change: it reads the file and plans it again itself before applying.

## Setting one up (operators)

From Kuriko's own installs repo (not a customer's), signed in to gcloud as an operator in Kuriko's
organization:

```bash
kuriko managed
```

1. **The first time only:** it asks for Kuriko's organization, the folder customer projects go in,
   and the billing account. It saves them to `managed.json` at the top of the repo.
2. **The customer:**
   - their name and contact;
   - their email domains (only these can ever sign in);
   - their sign-in provider and region;
   - their first admin;
   - the admins and builders groups. For OIDC providers, give these exactly as the token carries
     them (Entra sends Object IDs).
3. **The plan, then a yes.** It creates `km-<customer>-NNNN` in the folder, labelled
   `kuriko-managed=true,kuriko-customer=<slug>`, and links billing.
4. **The install itself:** services, Terraform, the database (in the background) and images, the
   same as any other install.
5. **Sign-in:**
   - **Okta, Entra or other OIDC.** It writes `SETUP.md` into the install's folder. Send that to the
     contact; it has no secrets in it, and it tells their IT how to add Kuriko as an app (redirect
     URI included) and what to send back. When they reply, paste in:
     - the issuer (checked against its discovery document);
     - the client ID;
     - the client secret (hidden, and checked against their token endpoint). It goes straight into
       Secret Manager. Ask them to send it through a link that expires, never in email.
   - **Google Workspace.** You create the OAuth client in the Kuriko project, with the audience set
     to External and published. The app asks only for openid, email and profile, so Google doesn't
     review it, and Kuriko's email-domain check keeps everyone outside the customer out.
     `SETUP.md` asks the customer's Workspace admin to give `kuriko-web@<project>` the Groups Reader
     role. The install checks this at the end.
6. **Waiting on the customer?** Stop at any point with Ctrl-C. Run `kuriko managed --dir <project>`
   later and it picks up where it stopped.
7. **At the end** it prints the addresses to send them and offers to commit the install's folder.

After that, the usual commands work on a managed install:

- `kuriko upgrade --dir <project>`
- `kuriko policy plan|apply --dir <project>`
- `kuriko person remove …`
- `kuriko list`

`kuriko tools remove` refuses managed installs for now. Customers archive tools as usual; removing
archived ones for good is done by Kuriko on request.
- `kuriko destroy`

`kuriko groups` says it can't list the customer's groups on an operator's install, because their
directory isn't Kuriko's to read. On a self-serve install it works, from the customer's own gcloud.

Release installs pull images with an access key, so issue one per managed install (as for any
customer) and paste it when asked.

## Not yet

- Self-serve is Google Workspace only. Okta and Entra customers go through an operator.
- Upgrades are started by hand, one install at a time, by Kuriko's operators.
  New installs get the provisioner's version. Tell customers Kuriko moves them to new versions.
- There's no signup or payment: the access key comes from Kuriko.
- No custom domain. Addresses are Cloud Run's (`kuriko-web-<number>.<region>.run.app`).
- No private network path to customer data. Data sources must be reachable from the internet
  (allowlist Kuriko's egress, or use a public API).
- No customer-managed KMS key.
- The Okta and Entra steps in `SETUP.md` haven't been checked against real tenants.
- **Groups Reader for a service account from another organization hasn't been tried.** The only
  self-serve install so far is in Kuriko's own organization. The first customer will be the first
  to try it, so be around when they reach that step. If Google refuses, the fallback is domain-wide delegation
  with the `cloud-identity.groups.readonly` scope.
  Sign-in, sharing with teams and the Share panel's list of groups all depend on it.
- Nothing alerts an operator to a failed or waiting install. Look at the provisioner's logs, or wait for the customer to say.
