<p align="left">
  <img src="public/logo.svg" alt="Fondor Open Admin" width="80" />
</p>

<h1 align="left">Fondor Open Admin for Google Workspace</h1>

<p align="left">
  <strong>If you grew up on <a href="https://github.com/GAM-team/GAM">GAM</a>, this is what comes next.</strong><br/>
  A modern web UI for Google Workspace admin tasks — talking straight to Google's own Workspace APIs, with Gemini AI on top.
</p>

For years, [GAM](https://github.com/GAM-team/GAM) was *the* tool every Workspace admin had in their back pocket. It's a legend. But it lives in a terminal, and a lot of admin work is better with a form, a preview of what will change, and a confirm button.

This project puts those jobs in a clean web UI with AI superpowers. Instead of memorizing command flags or digging through the Admin Console, just type what you need in plain English, paste a bulk list, or click through the forms. It's GAM for the AI era.

It began as a wrapper around Google's [Workspace CLI](https://github.com/googleworkspace/cli) (`gws`). Today it calls Google's Workspace APIs directly, so there is no command-line tool to install: a service account key is all it needs.

> **Just want to use it on Windows?** [Download `OpenAdmin-win-x64.exe`](https://github.com/Michael-Civitillo/Fondor/releases/latest/download/OpenAdmin-win-x64.exe) and double-click it. Nothing to install, no command line. [Step by step ↓](#single-file-download-and-run)

> **Renamed.** This is the app previously called *Google Workspace Open Admin*. Only the name changed: an existing install keeps its data, settings and download names.

![Dashboard](docs/screenshots/dashboard.png)

## ✨ What it does

### Workspace operations

- 📧 **Email Delegation** — Give someone access to another user's mailbox. No password sharing, no drama. If Google refuses because the owner (or the delegate) is suspended, the dialog says so and offers to re-enable the account and retry, behind a typed confirmation.
- 🔎 **Delegate Lookup** — The reverse question: which mailboxes can *this person* read, and since when? Gmail only lists delegates per mailbox, so the lookup walks every active mailbox in the tenant (paged, cancellable; suspended accounts are counted but skipped, since Google won't read their settings) and shows every match with a one-click remove. Grants made through Open Admin show their exact date and operator from the audit log; everything else shows how long Open Admin has known about it, because Google doesn't record when a delegate was added.
- 📅 **Calendar Delegation** — Share a calendar with configurable permissions (free/busy, read, edit, full control).
- 👥 **Groups** — Browse and search groups, see who's in each one and change it (member, manager or owner), and look up every group a user belongs to.
- ✍️ **Email Signatures** — Write one template with fields like `{{name}}`, `{{title}}` and `{{phone}}`, and everyone gets it filled in from their own directory profile (work numbers only, never a private one). A line someone has nothing for is left out, so nobody ends up with a blank "Tel:". Try it on one person first (what they'd get, next to what they have), then apply it to a list or to everyone with a mailbox. The results keep each signature that was replaced, in case one needs putting back.
- 🔄 **Calendar Transfer** — Hand off calendar ownership to another user. Great for offboarding.
- 📬 **Email Transfer** — Set up auto-forwarding from one mailbox to another. External-domain transfers require explicit confirmation.
- 🗂️ **Drive Transfer** — Pick folders in a user's Drive and hand ownership of each folder, and everything inside it, to another user in the same tenant. Behind a typed confirmation.
- 🙋 **New User** — Create an account for someone joining: their name, an address on one of your domains, an optional organisational unit, and the groups they should be in. Open Admin picks a temporary password and shows it once; the account has to choose its own at first sign-in. On the same page, reset the password of someone who is locked out, with an optional "sign them out everywhere" for an account that may be in the wrong hands. Passwords are never written to the audit log.
- 🎟️ **Licences** — How many accounts hold each licence type, and which licences you are probably paying for and not using: the ones on suspended accounts (a suspended account still uses its licence) and on accounts nobody has signed in to for 180 days. Covers Workspace itself and its add-ons (Gemini, Voice, Vault and the rest). Also lists active accounts without a Workspace licence, assigns and removes licences behind a typed confirmation, and exports everything as CSV. Google's API says who holds a licence, not how many you bought, and the page says so instead of guessing what is spare.
- 🌐 **Domain Change** — Switch a user's primary email to a different domain in your tenant. Server-side preflight + read-after-write verification.
- 👋 **Offboarding** — One screen for the whole hand-over. Vacation responder, mail forwarding, calendar + Drive ownership transfer, removal from every group, OAuth token revocation, a new password nobody knows, and sign-out — in the right order, with full diff preview before anything fires. The account is locked but stays active, so mail keeps reaching the successor; suspend it from here once that is no longer needed (Google refuses all new mail to a suspended account).
- 🧮 **Bulk Operations** — Paste or upload a CSV and run one operation across many users: add or remove a mailbox delegate, set up forwarding, add or remove group members, share calendars, suspend accounts or re-enable them. A first row may name the columns, in any order. Every row is validated before anything fires, repeated rows are skipped, each row reports its own result, and the results export as a CSV. The operations that take something away ask for their own word ("SUSPEND 12", not a generic "RUN 12").
- 💾 **Mailbox Export** — Back up a user's entire Gmail mailbox to a portable file. Choose **NDJSON** for a full-fidelity backup (raw MIME with labels and dates preserved, restorable via Mailbox Import) or **mbox** for a standard mailbox file you can open in Thunderbird, Apple Mail, or convert to PST. Walks the mailbox page by page, streams straight to disk, cancellable mid-run (you keep what's gathered).
- 📥 **Mailbox Import** — Restore a mailbox export into another user. Recreates the source's labels by name, then inserts every message via IMAP-style append (no re-delivery, no spam reclassification) with original dates intact — gated behind a typed confirmation since it writes into a live mailbox.
- 🩺 **Security Check** — One read-only pass over the whole tenant for the things that most often lead to trouble: accounts without 2-Step Verification (administrators first), active accounts nobody signs in to (30 days to a year, your pick), mailboxes forwarding mail outside your domains — by the forwarding setting or by a filter, with the ones that delete the original called out — outside apps holding access to mail, Drive or admin settings, with who granted each, and **domain-wide delegation**: every app granted the right to act as any user, who granted it and with which permissions, including any permissions Open Admin's own service account holds but never uses. Google only lets an app read delegation from the admin log, so that part covers grants and changes from the last six months, and the page says so. It also checks that each of your domains publishes the three DNS records that stop other people sending mail in your name (**SPF, DKIM and DMARC**), and says in a sentence what is wrong with any that don't. Forwarding and app findings have a **Fix** button (turn the forward off, delete the filter, revoke the app for the accounts the scan found that granted it), each behind a typed confirmation. The page remembers the last scan and marks what is **new since then**, and it can test Open Admin's own key for access it was given and doesn't need. Paged and cancellable, CSV export, and it won't call a check clean if there were accounts it couldn't read.
- 📈 **Activity Reports** — Sign-in and Admin Console activity straight from Google's Reports API, by user and period, with CSV export.
- 🔍 **Sharing Audit** — Per-user or tenant-wide Drive scan that surfaces every file shared outside your verified domains, including link-shared / "anyone with link" content. Cancellable, progress-tracked, CSV export, and one-click "revoke external sharing" per file or in bulk — strips only external permissions, leaves internal collaborators alone. A second scan covers **shared drives**, which belong to no user and so are invisible to the per-user one: who outside the organisation is a member of each drive, and which files inside are shared further (report only). Domain aliases count as inside the organisation.
- 🏢 **Multi-Tenant Support** — Configure multiple Google Workspace environments (Production, Sandbox, etc.) and switch between them instantly from the sidebar. Per-request tenant isolation — nothing carries over between tenants.

### AI-powered (Gemini)

- ✨ **AI Command** (right on the dashboard) — Type what you need in plain English. *"Give sarah access to john's mailbox"* → it parses the intent, validates the params, shows you what it'll do, and waits for your OK. No menu hunting, no extra clicks.
- 🛡️ **User Audit** — Enter a user's email and get a full AI-generated report: who has access to their mailbox, calendar sharing rules, forwarding config, group memberships, recent sign-ins, and security flags.
- 🧾 **Security Digest** — On the Activity Reports page: a Gemini summary of the last few days of sign-in and admin activity, so you read a paragraph instead of a log.

### Safety & ops

- 🔐 **Password gate + signed sessions** — App refuses to serve any route without `APP_PASSWORD` set. HMAC-signed session cookies, 12h TTL, rate-limited login, and signing out revokes the token server-side rather than only clearing the cookie. Changing `APP_PASSWORD` signs out everyone who used it.
- 🔑 **Single sign-on (OIDC)** — Sign in with Google, Microsoft Entra ID, Okta, or any OpenID Connect provider instead of (or alongside) the shared password. A pop-up wizard registers the app, checks the issuer, runs a real test sign-in, and only then enables it. Allowlist by domain or email; sessions and audit entries record who signed in. Taking someone off the allowed list, or switching single sign-on off, ends their session at once.
- 🧭 **First-launch onboarding** — A fresh install takes you straight to the guided setup on first login. Hand it your service account key and it fills in the Google side for you: one link switches on the APIs in the right project, another opens the Admin console with the client ID and scopes already entered. Saving the tenant checks the connection with Google there and then, and names the one thing that is wrong (a typo in the admin address, a missing approval, an API that is off) instead of failing later. Skip it or come back to it any time from **Setup** in the sidebar.
- 🚦 **Connection status, everywhere** — The dashboard shows who Open Admin is connected as and how many permissions Google has authorised. A page that needs a permission the tenant doesn't have says so at the top, before you fill in the form. Opening the dashboard checks again when the last result is a day old, or only minutes old if nothing worked, so an outage doesn't leave warnings behind.
- 🔎 **Audits-only mode** — Not ready to grant everything? Start a tenant on six permissions (four of them read-only by Google's own definition) and run Security Check, Sharing Audit and Activity Reports. Move to the full set when you want the rest.
- 💼 **Portable configuration** — Export everything — single sign-on settings, tenants, and the service-account key files themselves — to one JSON bundle from **App Settings**, and restore it on another server in one click. Keys are written back to disk automatically (relocated if the original path doesn't exist there), with a preview first and a typed confirmation only when overwriting an already-configured server.
- 🔔 **Update notice (opt-in)** — Off by default. Tick one box in **App Settings** and Open Admin asks GitHub about twice a day which release is the newest, then shows a one-line note in the menu when yours is older. It downloads and installs nothing, and the request says nothing about your organisation. Until you tick the box it contacts nobody.
- 🛡️ **CSRF protection** — Same-origin Origin/Referer check on every mutating API route, validated against the canonical request host.
- ⚠️ **Confirmation dialogs, enforced server-side** — Every destructive action (domain change, calendar transfer, external email transfer, offboarding, account suspension, account creation, password reset, licence changes, signature replacement, Drive transfer, mailbox import, bulk un-share) shows a before→after diff and requires you to type the target email or identifier. The API re-checks that typed value, so the guard holds for anything calling the routes directly, not just the browser.
- 📜 **Audit log** — Append-only JSON-lines log of every mutation and every sign-in — tenant edits and wrong passwords included — recording which operator ran it (their single sign-on address, or `password-session`), with secrets redacted and rejected payloads bounded (`AUDIT_LOG_PATH` env var to control location). Rotates at 8 MB keeping three older files, so a long-running install stays bounded at ~32 MB. The **Audit Log** page reads it in the app: filter by action, outcome, tenant and date, and export what you see as CSV.
- 🧪 **Atomic config writes** — `tenants.json`, `sso.json` and `app-config.json` share one store implementation: tmp-file + fsync + rename with an in-process mutex, so a crash mid-write can't corrupt your config.

### Polish

- 🌗 **Dark mode** — Auto-detects your system preference, persists across reloads, one-click toggle in the sidebar.
- 🌈 **RGB accents** — A hint of spectrum lighting where it earns its place: a soft aura behind the logo, a light bar on the active nav item, a ring around the AI command bar while you type, and a glow on hovered cards. Everything freezes under `prefers-reduced-motion`.
- 🪟 **Cross-platform** — Tested on macOS, Linux, and Windows 11 (handles CRLF line endings and AV-related file lock retries).

<details>
<summary>🌗 Dashboard in dark mode</summary>

![Dashboard — dark mode](docs/screenshots/dashboard-dark.png)

</details>

<details>
<summary>📸 More screenshots</summary>

Every page, in sidebar order. They show a sample tenant (`example.com`), not real data.

### Email Delegation
![Email Delegation](docs/screenshots/email-delegation.png)

### Delegate Lookup
![Delegate Lookup](docs/screenshots/delegation-lookup.png)

### Calendar Delegation
![Calendar Delegation](docs/screenshots/calendar-delegation.png)

### Groups
![Groups](docs/screenshots/groups.png)

### Email Signatures
![Email Signatures](docs/screenshots/signatures.png)

### Email Transfer
![Email Transfer](docs/screenshots/email-transfer.png)

### Calendar Transfer
![Calendar Transfer](docs/screenshots/calendar-transfer.png)

### Drive Transfer
![Drive Transfer](docs/screenshots/drive-transfer.png)

### New User
![New User](docs/screenshots/new-user.png)

### Licences
![Licences](docs/screenshots/licenses.png)

### Domain Change
![Domain Change](docs/screenshots/domain-change.png)

### Offboarding
![Offboarding](docs/screenshots/offboarding.png)

### Bulk Operations
![Bulk Operations](docs/screenshots/bulk.png)

### Mailbox Export
![Mailbox Export](docs/screenshots/mailbox-export.png)

### Mailbox Import
![Mailbox Import](docs/screenshots/mailbox-import.png)

### Security Check
![Security Check](docs/screenshots/security-check.png)

### Sharing Audit
![Sharing Audit](docs/screenshots/sharing-audit.png)

### User Audit
![User Audit](docs/screenshots/audit.png)

### Activity Reports
![Activity Reports](docs/screenshots/activity-reports.png)

### Audit Log
![Audit Log](docs/screenshots/audit-log.png)

### Setup
![Setup](docs/screenshots/setup.png)

### Tenants
![Tenants](docs/screenshots/tenants.png)

### Single Sign-On
![Single Sign-On](docs/screenshots/sso.png)

### App Settings
![App Settings](docs/screenshots/settings.png)

### Sign-in
![Sign-in](docs/screenshots/login.png)

</details>

## ⬇️ Pick how you want to run it

Same app, same features. Choose what suits you and the machine it's on:

| | Windows | macOS | Linux |
|---|---|---|---|
| **Single file, nothing to install** | ✅ `OpenAdmin-win-x64.exe` | ✅ `open-admin-macos-arm64` (Apple silicon) | ✅ `open-admin-linux-x64` |
| **From source** — `npm run dev` / `npm start` | ✅ | ✅ | ✅ |
| **Docker** — `Dockerfile` in the repo | ✅ Docker Desktop | ✅ Docker Desktop | ✅ |
| **For a team, behind Cloudflare Tunnel + Access** | any of the above → [deployment guide](docs/DEPLOY-CLOUDFLARE.md) | | |

Your configuration moves between all of them: **App Settings → Configuration backup** exports tenants, single sign-on and the service-account keys as one file, and restores it anywhere. Intel Macs: run from source or Docker for now.

### Single file: download and run

Grab the file for your OS from the [latest release](https://github.com/Michael-Civitillo/Fondor/releases/latest). Each has a `.sha256` next to it if you want to verify the download.

**Windows**

1. Download [`OpenAdmin-win-x64.exe`](https://github.com/Michael-Civitillo/Fondor/releases/latest/download/OpenAdmin-win-x64.exe). If your browser holds it back as "not commonly downloaded", choose **Keep**.
2. Double-click it. Nothing is installed and you don't need administrator rights. If Windows shows "Windows protected your PC", click **More info → Run anyway** — the file isn't code-signed yet, so Windows doesn't recognise it.
3. A console window opens and, a few seconds later, so does your browser, already signed in. There is no password to choose.

Keep the console window open while you work — closing it stops the app. Next time, double-click the same file; your settings are still there.

**macOS** (Apple silicon) — in Terminal:

```bash
chmod +x ~/Downloads/open-admin-macos-arm64
xattr -d com.apple.quarantine ~/Downloads/open-admin-macos-arm64
~/Downloads/open-admin-macos-arm64
```

The build is signed ad hoc rather than notarised, so without the `xattr` line macOS refuses it ("Apple could not verify…"). Allowing it under **System Settings → Privacy & Security → Open Anyway** works too.

**Linux** (x86-64) —

```bash
chmod +x ~/Downloads/open-admin-linux-x64
~/Downloads/open-admin-linux-x64
```

Then, on every OS: your browser opens at `http://localhost:3000`, already signed in. 🎉

Everything is inside that one file — the runtime, the app, the lot. No Node.js, no `npm install`, no command-line tools. It serves **this machine only**: the server listens on loopback, so nothing is exposed to your network and no firewall prompts. You still need a **service account with domain-wide delegation** before you can run operations — the app walks you through it on first launch ([Auth setup](#-auth-setup-the-important-part)).

**Where things live**

| | The app (disposable, replaced on upgrade) | Your data |
|---|---|---|
| Windows | `%LOCALAPPDATA%\GoogleWorkspaceOpenAdmin\app\` | `%LOCALAPPDATA%\GoogleWorkspaceOpenAdmin\data\` |
| macOS | `~/Library/Application Support/GoogleWorkspaceOpenAdmin/app/` | `…/GoogleWorkspaceOpenAdmin/data/` |
| Linux | `~/.local/share/GoogleWorkspaceOpenAdmin/app/` | `…/GoogleWorkspaceOpenAdmin/data/` |

**Upgrading:** download the new file and run it — your data is untouched and the old copy of the app is cleaned up. **Uninstalling:** delete the file and the `GoogleWorkspaceOpenAdmin` folder. **Stopping:** Ctrl+C in the console, or close it.

**If something's off**

- **Need the sign-in password?** Normally you don't: starting the app signs you in, and starting it again signs you back in if the session has run out. A password does exist, for signing in from a different browser. Choose your own by running the file with `--set-password`, or read the generated one from `launcher.json` in the data folder. (On Windows, paste `%LOCALAPPDATA%\GoogleWorkspaceOpenAdmin\data` into the File Explorer address bar to get there. The console window also prints the folder when it starts.)
- **Would rather type a password every time?** Run it with `--no-auto-sign-in`: the browser opens on the sign-in page instead.
- **Port 3000 already in use, or reserved by Windows?** The app moves to the next free port for that run and opens your browser there. Single sign-on, if you set it up, is tied to the usual port: sign in with the password that time, or close whatever has the port.
- **It says it could not start?** On Windows the window stays open so you can read why; the same text is saved in `logs\launcher.log` in the data folder.

<details>
<summary>Command-line options and extras</summary>

```
open-admin [options]

  --port <n>           HTTP port (default 3000, remembered after first use;
                       without this flag a busy port moves to the next free one)
  --host <addr>        bind address (default 127.0.0.1 — this machine only)
  --data-dir <path>    where tenants, sign-on config, audit log and keys live
  --root <path>        override the whole application folder: app cache, and data
                       unless OPEN_ADMIN_DATA_DIR says where that is
  --set-password       choose the sign-in password yourself
  --password <pw>      set the sign-in password (saved; visible in the process list)
  --no-auto-sign-in    open the sign-in page instead of signing in automatically
  --no-browser         don't open a browser window on start
  --reset-app-cache    re-extract the bundled application files
  --version, -v        print version information
  --help, -h           show this help
```

**Portable mode.** Create an empty file called `portable.txt` next to the executable and it keeps everything beside itself instead of in your user profile — handy for a USB stick or a locked-down machine. The console says when portable mode is on, and every start checks the application files beside the program against the program itself, unpacking a fresh copy if anything was changed or added. Keep that folder somewhere only you can write to.

**Extra settings.** Optional keys like a Gemini API key can go in a `launcher.env` file in the data folder (`KEY=value`, one per line), so you never touch system environment variables. Real environment variables win over that file. This is also where `APP_ALLOWED_ORIGINS` goes if you put the single-file build behind a [Cloudflare Tunnel](docs/DEPLOY-CLOUDFLARE.md), and where proxy settings (`HTTPS_PROXY`, `NO_PROXY`) can go. Settings that would turn off certificate checks or load other code (`NODE_OPTIONS`, `NODE_TLS_REJECT_UNAUTHORIZED` and the like) are ignored there, with a warning. Relative paths in settings (`AUDIT_LOG_PATH`, `SSO_CONFIG_PATH`, `GWS_CREDENTIALS_DIR`) are taken from the data folder.

**Changing the port** changes the sign-in URL, so update the redirect URI in your identity provider if you use single sign-on.

</details>

Building it yourself, or wondering how it works: [`packaging/README.md`](packaging/README.md).

### Docker

```bash
docker build -t open-admin .
docker run -d --name open-admin -p 3000:3000 -v open-admin-data:/data \
  -e APP_PASSWORD='something-long-and-random' open-admin
```

Open [http://localhost:3000](http://localhost:3000). State lives in the `open-admin-data` volume. On another port (`-p 3001:3000`), or to reach it from other machines, also name the address you type, or every sign-in is refused as cross-origin: `-e APP_ALLOWED_ORIGINS=http://localhost:3001`. To serve it under a real hostname, set `APP_ALLOWED_ORIGINS=https://admin.example.com` and put a proxy in front — the [Cloudflare guide](docs/DEPLOY-CLOUDFLARE.md) ships a ready-made Compose file with `cloudflared` alongside.

### From source

Everything below. Same commands on Windows, macOS and Linux.

## 🚀 Getting started

For development, or when you'd rather have the code in front of you.

You'll need:
- Node.js 20+
- A Google Workspace super admin account
- A Google Cloud project you can create a service account in (a new, empty one is fine)

```bash
git clone https://github.com/Michael-Civitillo/Fondor.git
cd Fondor
npm install

# Required: set the password gate before starting the server
export APP_PASSWORD='something-long-and-random'

npm run dev
```

Hit [http://localhost:3000](http://localhost:3000), log in with your `APP_PASSWORD`, and the setup guide takes it from there. 🎉

### 🪟 Windows 11 (PowerShell)

Same flow, just different env-var syntax. Install Node.js 20+ from https://nodejs.org, then open **PowerShell** (or Windows Terminal):

```powershell
git clone https://github.com/Michael-Civitillo/Fondor.git
cd Fondor
npm install

# Required: password gate (current PowerShell session only)
$env:APP_PASSWORD = "something-long-and-random"

# Optional: a Gemini key for the AI features (or add it per tenant in the UI)
$env:GOOGLE_GENERATIVE_AI_API_KEY = "your-key-here"

# Fire it up
npm run dev
```

To make env vars persist across sessions, use the **Settings → System → About → Advanced system settings → Environment Variables** dialog, or run `setx APP_PASSWORD "..."` in PowerShell (closes/reopens the terminal to take effect).

If you'd rather use **Command Prompt** (`cmd.exe`), swap `$env:NAME = "value"` for `set NAME=value`. **Git Bash** uses the same `export NAME=value` syntax shown in the macOS/Linux instructions above.

## 🔐 Auth setup (the important part)

Open Admin signs in to Google as a **service account with domain-wide delegation**, which lets it act on behalf of any user in your org. **The Setup guide in the app does all of this with you**, and is the easy way; this section is the same thing written down.

1. **Create a service account and download a JSON key.** In the Google Cloud console: IAM & Admin → Service accounts → Create service account (it needs no roles), then its **Keys** tab → Add key → Create new key → JSON.

   If Google says key creation is disabled, your organisation has the *Disable service account key creation* policy on; someone with the Organisation Policy Administrator role has to turn it off for that project first.
2. **Give the key to Open Admin.** In **Setup** (or **Tenants → Add tenant**), drop the file onto the page. Open Admin checks it really is a service account key, stores it on the server readable only by the account the server runs as, and reads the client ID and project from it. If the key is already on the server, give its path instead.
3. **Switch on the APIs** in the key's project. Setup gives you one link that enables them all: Admin SDK API, Gmail API, Google Drive API, Google Calendar API and Enterprise License Manager API (that last one only for the Licences page).
4. **Authorise the service account for your domain.** In the Admin console: Security → Access and data control → API controls → Manage domain-wide delegation → Add new. Setup's link opens that form with the client ID and scopes already filled in; press **Authorise**. The full list is:
   - `https://www.googleapis.com/auth/gmail.settings.sharing`
   - `https://www.googleapis.com/auth/gmail.settings.basic` (also Security Check — forwarding and filters; Email Signatures)
   - `https://www.googleapis.com/auth/gmail.readonly` (Mailbox Export)
   - `https://www.googleapis.com/auth/gmail.insert` (Mailbox Import)
   - `https://www.googleapis.com/auth/gmail.labels` (Mailbox Import — recreate labels)
   - `https://www.googleapis.com/auth/calendar`
   - `https://www.googleapis.com/auth/admin.directory.user` (New User, Domain Change, Offboarding, Security Check)
   - `https://www.googleapis.com/auth/admin.directory.user.security` (Offboarding — OAuth token revoke, sign-out; Security Check — connected apps)
   - `https://www.googleapis.com/auth/admin.directory.domain.readonly` (Domain Change, Sharing Audit)
   - `https://www.googleapis.com/auth/admin.directory.group` (Groups, New User — joining groups, Offboarding — removal from groups)
   - `https://www.googleapis.com/auth/apps.licensing` (Licences)
   - `https://www.googleapis.com/auth/admin.reports.audit.readonly` (Activity Reports, Security Digest, recent sign-ins in User Audit, Security Check — domain-wide delegation)
   - `https://www.googleapis.com/auth/admin.datatransfer` (Offboarding — Drive ownership transfer)
   - `https://www.googleapis.com/auth/drive.metadata.readonly` (Sharing Audit)
   - `https://www.googleapis.com/auth/drive` (Sharing Audit — revoke external sharing)
5. **Enter a super admin's address and save.** Open Admin acts as that account. Saving runs the connection check: a token for every permission, plus one small read through each API. It tells you if the address has a typo, if the service account isn't authorised yet, which permissions are missing, whether an API is switched off, and whether Google accepts the address as an administrator. A request that got lost on the way is reported as that, never as a missing permission. Run it again any time from **Tenants → Check connection**.

**Upgrading from 0.2?** `apps.licensing` is the one new scope, and only the Licences page needs it. Everything else keeps working without it, and the Licences page tells you the exact step if it is missing.

### Starting with audits only

Fifteen permissions, including full Drive and inserting mail, is a lot to grant on day one. A tenant can start on the **Audits only** set instead, which is enough for Security Check, Sharing Audit (My Drive files) and Activity Reports:

- `https://www.googleapis.com/auth/admin.directory.user.readonly` (list accounts)
- `https://www.googleapis.com/auth/admin.directory.user.security` (Security Check — connected apps)
- `https://www.googleapis.com/auth/admin.directory.domain.readonly` (which domains are yours)
- `https://www.googleapis.com/auth/admin.reports.audit.readonly` (Activity Reports; Security Check — domain-wide delegation)
- `https://www.googleapis.com/auth/drive.metadata.readonly` (Sharing Audit)
- `https://www.googleapis.com/auth/gmail.settings.basic` (Security Check — forwarding and filters)

With this set Open Admin cannot read mail or the contents of files, and cannot edit users, groups, files or calendars. Every page that needs more says so at the top, before you fill anything in.

It is not strictly read-only, and you should know where the edges are. Four of the six are read-only by Google's own definition. The other two have no read-only form, so each allows a little more than reading:

- `admin.directory.user.security` is the only way to list the apps connected to an account. It also allows revoking an app's access and signing a user out, which the Security Check offers as a fix.
- `gmail.settings.basic` is the narrowest way to read a mailbox's forwarding settings and filters. It also allows changing mail settings such as filters and signatures (never reading mail), so the Security Check can delete a forwarding filter and the Email Signatures page still works.

Open Admin does those only when you ask, after a confirmation.

Pick the set in Setup or on the Tenants page. It has to match what you authorised in Google; if the two disagree, the connection check notices and offers to switch the tenant. To move up later, change the tenant to **Everything** and authorise the full list.

### Without the UI

For a single Workspace you can skip tenants and give the server its credentials in the environment:

```bash
export GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE=/path/to/service-account.json
export GOOGLE_WORKSPACE_ADMIN_EMAIL=admin@yourdomain.com
```

(The variable names date from when the app wrapped Google's CLI; they are kept so existing installs keep working.)

For the AI features, you'll also need a [Gemini API key](https://aistudio.google.com/apikey), per tenant in the UI or as:
```bash
export GOOGLE_GENERATIVE_AI_API_KEY=your-key-here
```

Without one, everything but AI Command, User Audit and the Activity Reports digest works, and the dashboard says where to add it.

## 🔒 Production deployment

Open Admin is designed to be safe to run against a real tenant, but a few env vars matter:

| Variable | Required | What it does |
|---|---|---|
| `APP_PASSWORD` | ✅ | Password gate. App refuses to serve any route without it. |
| `APP_SESSION_SECRET` | recommended | Key that signs session cookies. Unset, the server generates one and keeps it in `session-secret` (mode 0600) beside `tenants.json`, so sessions survive a restart. Set it explicitly when the data directory is not persistent, or when several instances share sessions. |
| `GOOGLE_WORKSPACE_ADMIN_EMAIL` | ✅ for Admin SDK ops | Subject for service account impersonation. |
| `GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE` | ⚠️ if not using per-tenant config | Path to service account JSON. |
| `GOOGLE_GENERATIVE_AI_API_KEY` | ⚠️ for AI features | Gemini API key. |
| `GEMINI_MODEL` | optional | Gemini model the AI features use. Defaults to `gemini-3.6-flash`. |
| `APP_ALLOWED_ORIGINS` | ✅ behind a proxy | Comma-separated public origin(s) browsers use, e.g. `https://admin.example.com`. Behind Cloudflare Tunnel, nginx or Docker with a hostname the browser's `Origin` is the public URL while the server only knows the address it bound — without this every mutating request is refused (403). |
| `TRUSTED_PROXY` | optional | Set to `true` when nothing but a trusted proxy can reach the app. The limit on password guesses is then kept per address, taken from the last entry of `X-Forwarded-For`, so the proxy has to add it. Cloudflare does; for nginx: `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`. |
| `OPEN_ADMIN_DATA_DIR` | optional | Where `tenants.json`, `app-config.json`, `sso.json`, `delegation-sightings.json`, `connection-health.json`, `signed-out.json`, `audit.log` and uploaded or imported keys (`credentials/`) are kept (defaults to the working directory). Move the folder as a whole and its uploaded keys are found where it is now. An uploaded key is deleted with the last tenant that uses it, or when that tenant gets another key; restoring a configuration deletes none and lists the ones it leaves unused. The packaged Windows build sets this to your user profile. |
| `AUDIT_LOG_PATH` | optional | Override location of the append-only audit log (defaults to `./audit.log`). At 8 MB it rotates to `audit.log.1`, shifting older files up to `.3` and dropping the rest — about 32 MB of history, all mode 0600. The in-app viewer reads the current file; the rotated ones are there for your own archive or log shipper. |
| `GWS_CREDENTIALS_DIR` | optional | Allowlist a directory; tenant credential paths must live underneath it, and uploaded keys are stored there. Open Admin only ever deletes its own copies from it, never a file you put there. |
| `SSO_CONFIG_PATH` | optional | Override location of the single sign-on config (defaults to `./sso.json`). |
| `APP_SSO_DISABLED` | optional | Set to `true` to switch single sign-on off and restore password login without editing `sso.json`. |
| `APP_SSO_ALLOW_PRIVATE_ISSUER` | optional | Set to `true` to use an identity provider on your own network: an OIDC issuer at a private, loopback or link-local address, at a name that only exists internally (`keycloak`, `sso.lan`, `idp.corp`), or at a name that resolves to a private address. Refused by default when an issuer is set up or changed: the server performs the discovery fetch, so an unrestricted issuer check would tell any signed-in user which ports answer on the server's own network. An issuer that was already saved keeps working without it, under the rule earlier versions applied (literal private addresses, `localhost`, `.local` and `.internal` names need the setting). |
| `APP_SSO_TRUST_UNVERIFIED_EMAIL` | optional | Set to `true` to accept a sign-in whose ID token has no `email_verified: true` claim. Refused by default, except for Entra ID where the UPN is administrator-controlled. Only set this when the provider's directory is the source of truth for addresses. |
| `OPEN_ADMIN_DNS_SERVERS` | optional | DNS servers the Security Check asks for SPF, DKIM and DMARC records, comma-separated (e.g. `8.8.8.8,1.1.1.1`). Defaults to the machine's own. Set it where internal DNS answers differently from the public internet. |
| `OPEN_ADMIN_UPDATE_URL` | optional | Where the opt-in update check asks for the newest release, in place of GitHub (an internal mirror). Must answer `{"tag_name": "v1.2.3", "html_url": "..."}`. Has no effect while the check is off. |
| `NODE_OPTIONS` | optional | Memory caps for the Node process. The Docker image ships `--max-old-space-size=768 --max-semi-space-size=4`; pass the same when you run from source on a small host. Without a cap Node sizes its heap from the machine's total memory and holds on to it long after a request finishes. The single-file build has its memory settings built in and needs nothing here. |

State configured in the UI lives next to `tenants.json`: `sso.json` (single sign-on, mode 0600), `app-config.json` (onboarding state, and whether the update check is on) and `session-secret` (the generated cookie-signing key, mode 0600) — all gitignored, all written atomically with 0600 permissions, and everything but `session-secret` is covered by the configuration export below.

Run behind HTTPS in production. The app sets HSTS, X-Frame-Options, X-Content-Type-Options, and Referrer-Policy on every response.

**Running on a small box?** `npm start` runs `next start`, which supervises a
second Node process — both together idle around 282 MB. The build also emits a
self-contained server, which is what the Docker image runs:

```bash
npm run build
cp -r public .next/standalone/                # static assets the server serves
cp -r .next/static .next/standalone/.next/
OPEN_ADMIN_DATA_DIR="$PWD" node .next/standalone/server.js   # one process, ~97 MB idle
```

**Keep `OPEN_ADMIN_DATA_DIR`, and never point it inside `.next`.** It is where
your tenants, their keys and the audit log are kept, and every build empties
`.next`. The server answers on every network address of the machine; add
`HOSTNAME=127.0.0.1` when only a proxy on the same machine should reach it.

To keep V8 from sizing its heap to the whole machine, start it the way the
Docker image does:

```bash
OPEN_ADMIN_DATA_DIR="$PWD" NODE_OPTIONS="--max-old-space-size=768 --max-semi-space-size=4" \
  node --heap-growing-percent=20 .next/standalone/server.js
```

`--heap-growing-percent` has to go on the command line: Node refuses it in
`NODE_OPTIONS`. It makes Node collect garbage sooner, which costs a little CPU
and keeps a busy session about 30 MB smaller.

> **Behind a reverse proxy?** Set `APP_ALLOWED_ORIGINS` to the URL people type
> (`https://admin.example.com`). The CSRF check compares the browser's `Origin`
> against the address the server bound, which behind a proxy is never the
> public name — so without it every POST, sign-in included, is refused with 403.
> Step-by-step for Cloudflare Tunnel + Access, including a Docker Compose file:
> [docs/DEPLOY-CLOUDFLARE.md](docs/DEPLOY-CLOUDFLARE.md).

## 🔑 Single sign-on (OIDC)

The shared `APP_PASSWORD` is fine for one admin on a laptop. For a team, connect your identity provider instead: **Single Sign-On** in the sidebar opens a pop-up wizard that walks through the whole thing.

1. **Provider** — Google Workspace, Microsoft Entra ID, Okta, or any other OpenID Connect provider (Auth0, Keycloak, JumpCloud, …).
2. **Register app** — provider-specific instructions plus the exact redirect URI to paste in (`<base URL>/api/auth/oidc/callback`).
3. **Credentials** — issuer URL, client ID, client secret. *Check issuer* fetches the provider's discovery document from the server, so you know the endpoints are reachable before anything is saved.
4. **Who can sign in** — allowed email domains and/or addresses (mandatory for Google, since any Google account can complete the handshake). Keep the password form as a fallback (default) or turn it off.
5. **Test & enable** — save (stored disabled), run a real sign-in in a pop-up and see the email, name and access decision that came back, then enable. Turning the password form off requires a passing test first.

Under the hood: authorization code flow with PKCE; the ID token's signature, issuer, audience, expiry and nonce are verified via [openid-client](https://github.com/panva/openid-client); the `email` claim (or `preferred_username` / `upn` for Entra ID) is checked against the allowlist; an allowed account gets the same 12-hour signed session as a password login, and audit-log entries (`auth.sso_login`, `auth.sso_test`, `auth.sso_config.save`, …) record who did what.

The configuration — including the client secret — lives in `sso.json` (gitignored, mode 0600, next to `tenants.json`; relocate it with `SSO_CONFIG_PATH`). Locked out because the provider is down or misconfigured? Set `APP_SSO_DISABLED=true` on the server (or delete `sso.json`) and the password form comes back.

## 💼 Moving servers: configuration export / import

**App Settings → Configuration backup** exports the whole setup as one JSON bundle, and restores it on any other instance. Back up: click **Review & export** and type the confirmation it asks for. Restore: install the app, log in, pick the file, click **Review & import**. That's it.

- The bundle contains everything: single sign-on settings (client secret included), every tenant with its Gemini key, and the **service-account JSON key files themselves** — so the restore needs no side-channel key copying. Treat the file like a password.
- On import, key files land in the credentials directory — `GWS_CREDENTIALS_DIR` if set, else `./credentials/`. A bundle's original path is reused only when it already sits inside that directory; anything else (a Windows export restored onto Linux, a path from someone else's home directory, an absolute path chosen by whoever wrote the bundle) is relocated there and the tenant re-pointed automatically, so restoring a file cannot write outside the one directory the app owns. A file already there that holds another key is left alone, and the bundle's key gets a name of its own. A restore that fails puts everything back as it was.
- Import **replaces** the target server's single sign-on settings and tenant list (it's a restore, not a merge) and previews what's inside first. On a fresh server it's a single click; overwriting an already-configured server asks you to type `REPLACE`.
- A restored single sign-on configuration keeps the password form on until it passes a test sign-in on the new server, so a bundle can never lock you out. A bundle exported without secrets can't restore single sign-on at all (the settings are skipped with a warning) unless the server already holds the same client's secret.
- The **Include secrets and key files** checkbox picks which download you get. Ticked (the default), **Review & export** asks you to type `EXPORT SECRETS` first — the file it then hands over carries every service-account private key and the single sign-on client secret, so the server refuses to produce it on a bare link a stray click or an embedded image could follow. Unticked, **Export without secrets** is a plain download with the secrets and key files stripped, fine for sharing a config layout.
- The last step of **Setup** offers the same export, so a fresh setup ends with a backup in hand.

## 🏢 Multiple tenants (Production, Sandbox, etc.)

Got more than one Workspace environment? Go to **Tenants** in the sidebar and add each one with its own service account and admin email. The active tenant is always visible in the sidebar — switch between them with one click.

Each tenant is fully isolated: every command, delegation, audit, and transfer targets whichever tenant is active at the time. The active tenant ID is sent on every request via an `x-tenant-id` header and frozen at confirmation time, so a tenant switch mid-action can't accidentally fire against the wrong environment.

Tenant config is saved to `tenants.json` locally (gitignored — your credential paths stay on your machine).

## 🧰 Built with

- [Next.js](https://nextjs.org/) 16 (App Router)
- [Tailwind CSS](https://tailwindcss.com/) v4
- [shadcn/ui](https://ui.shadcn.com/) + [@base-ui/react](https://base-ui.com/)
- [Vercel AI SDK](https://sdk.vercel.ai/) + [Gemini](https://ai.google.dev/)
- [googleapis](https://www.npmjs.com/package/googleapis) — every Gmail, Calendar, Admin SDK, Drive, Licensing and Data Transfer call, made directly
- Web Crypto API (Edge-runtime safe HMAC sessions)
- [openid-client](https://github.com/panva/openid-client) — OpenID Connect relying party (discovery, PKCE, ID token validation) for single sign-on

## 💻 Dev stuff

```bash
npm run dev            # fire it up
npm run build          # production build
npm run lint           # check your work
npm run screenshots    # regenerate docs/screenshots/* in light + dark modes (needs a running app + APP_PASSWORD)

npm run package        # build the single-file desktop payload (needs Node 22+)
npm run package:exe    # Windows: assemble OpenAdmin-win-x64.exe
npm run package:bin    # Linux/macOS: assemble packaging/dist/open-admin
npm run package:smoke  # start a built binary and check it end to end
npm run test:launcher  # unit tests for the packaged launcher
npm run test:lib       # unit tests for the app's own logic (src/**/*.test.ts)
npm run test:e2e       # drive a built binary in a browser against a stand-in for Google
```

`test:e2e` needs a packaged build and Playwright, and takes about a quarter of
an hour. [`scripts/e2e/README.md`](scripts/e2e/README.md) explains how it works,
what it covers, and how the README screenshots are made from the same sample
organisation.

See [`packaging/README.md`](packaging/README.md) for how the single-file build
is put together.

## ⚠️ Heads up

This tool makes real changes to real Google Workspace accounts. Mistakes can lock people out, break email routing, or cause other headaches that are annoying to undo. Use it carefully, test in a sandbox first, and make sure whoever's running it knows what they're doing.

**This is provided as-is. No warranty, no guarantees, not my problem if something goes wrong.** You're responsible for what you do with it.

## 📄 License

MIT — do whatever you want with it.
