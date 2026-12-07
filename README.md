# tamper

A Tampermonkey userscript for `ntsc.narayanatalent.com`: result unlock, home-page
pop-up blocker, leaderboard forcing, **and an optional personal password manager**.

## `ntsc-force-result.user.js`

Install the file in Tampermonkey (or any userscript manager), then open
`ntsc.narayanatalent.com`. The NTSC Tools badge appears bottom-right; click it, press
**Alt + N**, type `s.ntsc`, or visit `/#ntsc-settings` to open the settings screen.

### Password manager (personal, OFF by default)

Settings → **Password manager** group → turn on **Password manager (personal, NOT
encrypted)**.

- **Multiple profiles** — save as many accounts as you like (yours, a sibling's, …)
  with profile name, mobile number/username, password and an optional login page.
- **Default profile** — the account used for auto-fill; set any profile as default.
- **Auto-open login** — opens `/login` when you are logged out (off by default even
  inside the manager, so normal browsing is never hijacked unless you ask for it).
- **Auto-fill** — fills the active profile's mobile number and password as soon as the
  login form appears. `+91` is stripped so the 10-digit field gets the right value.
- **Fill login button** — floating 🔑 pill on the login page. With more than one
  profile it asks which account to use.
- **Never auto-submits** — NTSC has a security-verification step, so you always click
  Login yourself.

#### Security notes

- Passwords are stored **as plain text** (Tampermonkey storage, falling back to
  `localStorage`) under `ntscPasswordVault`. There is **no encryption**. Anyone who can
  use the same browser profile — or read that browser's local data — can read them.
  Use this only on a personal device, never on a shared/school/library computer.
- The feature is **off by default** and stores/fills nothing until the master switch
  is turned on. The master switch, auto-fill, auto-open and the fill-button each have
  their own toggle.
- **Copy settings** never includes passwords.
- **Reset to defaults** turns the manager back off but does **not** delete the vault.
- Deleting passwords requires the explicit **Delete all passwords** button (two
  confirmations) or per-profile **Delete**.
- **Export** copies the vault as JSON for your own backup — it contains plain-text
  passwords, so keep it private.

### Other features

- Network-level result unlock and force-click for the Result button.
- Hidden Leader Board tab forcing with a cached leaderboard viewer.
- Home-page pop-up blocker (CSS + API + seen-flag + DOM sweeps).
