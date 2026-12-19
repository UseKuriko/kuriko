# Security questionnaire: standard answers

Short answers to the questions security reviews usually ask. The reasoning is in the [threat model](threat-model.md). "Install" means one company's Kuriko, in its own cloud.

## Data

**Where is our data stored?** In the install's Google Cloud project, in the region chosen at install: Postgres (policy, sharing, tool records, sessions, encrypted connection tokens, audit log), Cloud Storage (tool sources, build logs), Secret Manager (credentials).

**Does Kuriko copy data out of our sources?** The gateway reads rows when a tool or an AI app asks and doesn't keep them. A tool can save what it reads into its own records, in the install's database.

**Does any of our data go to Kuriko?** No company data. Kuriko receives: image pulls (access key and time); your GitHub or Google identity when someone signs in to make a key; and the daily usage report below.

**Does data go to AI providers?** Yes, when someone reads data through an AI app such as Claude: the rows, after masking and row rules, go to that app and its provider. Your agreement with that provider governs them. `policy.yaml` chooses which AI apps can connect.

**Telemetry?** One report a day from installs running Kuriko's released images: the Kuriko version and counts of people who built tools, published tools and people who opened one. No names, email addresses or company data. Kuriko can link it to the install's access key, and so to the account that made the key. Your admins see every report exactly as sent. It's on by default; `usage_report: off` in `policy.yaml` turns it off, and the first report waits a day, so you can do that before anything is sent. Kuriko keeps reports, to see how its use changes over time, and deletes yours when you ask. Field by field: [telemetry.md](../telemetry.md).

**Encryption at rest?** Google Cloud's default encryption for Postgres, storage and secrets. People's OAuth tokens are also encrypted with a Cloud KMS key in the project, rotated every 90 days. Customer-managed keys for the rest aren't supported.

**Encryption in transit?** HTTPS for all services. Database connections go through the Cloud SQL connector, encrypted.

**Backups?** Cloud SQL automated backups with point-in-time recovery, at Google's default retention. The database runs in one zone. Kuriko hasn't published recovery time or recovery point targets, and we haven't tested a restore for you: test one yourself.

**Deletion?** `kuriko destroy` removes the install, including its database. It keeps the KMS key, your own secrets, the state bucket and the project.

## Access

**How do people sign in?** Through your identity provider over OIDC. `kuriko install` sets up Google Workspace on Google Cloud, Entra ID on Azure, and Okta, Entra or another OIDC provider on AWS. SAML isn't supported yet. Only your own email domains get in. Multi-factor authentication is whatever your provider enforces.

**Provisioning and removal?** No SCIM. Accounts appear at first sign-in. Someone removed at the identity provider loses access within 24 hours; `kuriko person remove <email> --to <email>` does it at once, deletes their connections and hands on their tools.

**Roles and permissions?** Admins and builders come from your groups, through `policy.yaml`. It also grants groups read or write on each data source, with column masking and row rules. Tool owners share with people, teams or everyone, as viewers or editors, and with people and teams as builders, who may also change and publish the tool (with the Builder role from `policy.yaml`) but not its sharing or the data it reads; sharing never widens data access.

**Is there an audit log?** Yes, in the install's database: tool opens (allowed and denied), data reads and writes (including masked ones), deploys, publishing, sharing, reviews, record changes, connections, policy changes and person removal. The gateway can only add to it, and kuriko-web can only read it. A database administrator could still change it. Kuriko doesn't delete entries, and doesn't yet export to your security tools.

**Can Kuriko's staff access our install?** Not unless you give them access to your cloud.

## Application security

**Can a tool read data it shouldn't?** It reads only what it declared, as each viewer may see it. Tools run with no cloud permissions.

**Can a tool send data outside?** Not quietly. Its server code has no internet access (revisions deployed before this change keep it until redeployed), and the browser stops its pages loading from or connecting to any other address. **A builder who sets out to can still:** a page can navigate the viewer to another address with data in it. Treat builders as trusted not to do that. See the threat model.

**How is code reviewed before it reaches people?** With `reviews: org-wide` in `policy.yaml`, an admin approves changes everyone would see. New installs start with it off. Sharing with named people or teams isn't reviewed.

**Rate limiting?** Only on sign-in. The gateway has none yet.

**Penetration test?** Not yet. One internal review of the code has been done.

**Testing?** Unit, integration and end-to-end tests run on every pull request, including checks on access rules, and a contract every cloud adapter must pass.

**Dependencies?** Kuriko's own code: Dependabot and CodeQL check every change to this repository, and Dependabot opens fixes for known vulnerabilities. Tools your team builds: their dependencies and code aren't scanned yet.

**Reporting a vulnerability?** [SECURITY.md](../../SECURITY.md).

## Company

**Certifications (SOC 2, ISO 27001)?** None.

**Subprocessors?** Kuriko processes no company data. A data processing agreement and an uptime commitment aren't published yet: ask.
