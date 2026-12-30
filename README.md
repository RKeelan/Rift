# Rift

[![CI](https://github.com/RKeelan/Rift/actions/workflows/ci.yml/badge.svg)](https://github.com/RKeelan/Rift/actions/workflows/ci.yml)

Mobile-first front-end for local repositories.

## Usage

```powershell
bun install
bun run dev
```

`bun run dev` starts the Express API on port 13000 and the Vite dev server on port 5173. Open the Vite URL (not the Express port) during development.

The client is served under the `/rift/` sub-path, so the dev URL is <http://localhost:5173/rift/>. See [Sub-path deployment](#sub-path-deployment).

The development server refuses writes unless they are enabled, like any other instance (see [Access control](#access-control)). To edit and stage during development, set `RIFT_ALLOW_WRITES` first:

```powershell
$env:RIFT_ALLOW_WRITES = "1"
bun run dev
```

The Vite dev server listens on every interface. Its API proxy marks requests from other devices as forwarded and strips any Tailscale headers they carry, so the API refuses them; during development the API is usable only from this machine.

If `REPOS_ROOT` is unset, Rift infers it from the current working directory. When you run Rift from a checkout under your home directory, it looks for a common source directory name between your home directory and the checkout root, using the first match it finds. The recognised names are `src`, `source`, and `repos`, case-insensitively. If Rift cannot infer a source root that way, the server refuses to start — set `REPOS_ROOT` explicitly so a misconfigured run does not expose your entire home directory.

Set `REPOS_ROOT` explicitly to override that behaviour:

```powershell
$env:REPOS_ROOT = "C:\path\to\repos"
bun run dev
```

### Multiple roots

`REPOS_ROOT` accepts several directories separated by the platform path delimiter (`;` on Windows, `:` elsewhere). An entry written `Label=path` gives its root that label:

```powershell
$env:REPOS_ROOT = "C:\Users\you\Src\you;C:\Users\you\OneDrive\Notes;Home=C:\Users\you"
```

An entry is a label and a path only when the text before its first `=` contains no `/`, `\` or `:`, so `C:\a=b` and `/a=b` are read as paths. Rift refuses to start if an entry's label or path is empty, if a label contains `..`, or if two entries give the same label.

Each root's label qualifies every repo name the API returns—`you/Rift`, `Notes/Journal`, `Home/dotfiles`—and the client keeps the selected repo, drafts and collapsed groups under it. A root given a label keeps it. Any other root is named after its final path segment, and one whose label would equal another root's grows leftward until the labels differ, so adding a root can rename another: without `Home=`, the first root above would become `Src-you`. A drive root such as `O:\` is named after its letter (`O`), and the POSIX root `/` is named `root`. A repo name always resolves against the single root it names, so one root can never reach into another.

Rift lists and serves only the repositories that are immediate children of a root: directories, or links to directories, with a `.git` of their own. A request naming anything else under a root, such as a folder without a `.git` or a subdirectory of a repository, finds nothing, so a root can be a directory that holds other things besides checkouts, such as a home directory, without exposing them. Rift looks no deeper than a root's children, so point each root at the directory that holds the checkouts rather than at a tree containing them; the shallow scan is what keeps large sibling folders, such as photo or archive directories, from being walked on every dashboard load.

### Repo tabs

Each repo opened gets a tab in a strip at the top of every screen, with its name, without the root's label unless another open repo has the same name, and an x that closes it. A + at the end of the strip goes to the dashboard, as Home does, and is greyed out there, where picking a repo with a tab goes to that tab as it was left, and picking any other opens a new tab on Files. Closing the active tab shows its neighbour, and closing the last goes to the dashboard. A repo the server no longer knows closes only its own tab.

A tab stays built once it has been shown, with its file, side, scroll position, cursor and unsaved edits, and switching to it shows all of that at once. It reads again behind what it shows, since something else may have changed the repo meanwhile: its list, or its open file's text and changes, which the editor takes in place, keeping the cursor's line where it is on screen. An editor with unsaved edits keeps them, and a save then refuses a file changed since it was loaded, as it does without a switch. A tab out of sight does nothing else, and a navigation it makes, such as a stage finishing and leaving the file, moves only that tab. Unsaved edits in a tab that closes stay as a draft, which reopening the file offers back.

The Back gesture stays in the repo on screen, whatever the other tabs have done: from a file or History it goes to the tab's list, from the list to the dashboard, and from a dashboard reached that way it leaves the app. A dashboard reached by + or Home goes back to the tab it came from. What is on top of a file takes it first, after the on-screen keyboard: it closes the ⋮ menu, or answers Keep editing if Rift is asking before unsaved edits are discarded. With unsaved edits that no draft could keep, it asks rather than leaving.

The browser's history has one entry, which is replaced to show where the active tab is. Android's Back reaches the app through a `CloseWatcher`, armed only while Back has something to do, since Chrome's Back skips a history entry that a page added with no tap since, which is every entry of a relaunched app. Only Android's Chrome is watched: a close watcher on a desktop hears Esc rather than the browser's Back, and Esc in the editor must not leave the file. There, or in a browser with no `CloseWatcher`, the browser's Back leaves the app, and the bar's arrow, the strip and Home move around it.

The open tabs, the active one and where each is are kept in `localStorage`, so an installed app, which starts at the app's start URL, comes back to the tab left active, at the file left open; each other tab goes to its file as it is first shown. If it was left on the dashboard, it comes back there, with the tabs still open. A page loaded at another URL, such as one typed in or left by an older version, moves the active tab there.

### Starting sessions

Rift can start an agent session, such as Claude Code's, in a repo on the server machine. `RIFT_SESSION_COMMAND` sets the program to run, and its arguments, as a JSON array of strings; Rift runs it without a shell, with every `{path}` in an argument replaced by the repo's path and every `{label}` by the session's label. While it is set and writes are allowed, each repo card on the dashboard has a button that runs it, and shows when it has finished. `RIFT_SESSION_LABEL` sets the button's label, in which `{name}` stands for the repo's folder name; it defaults to `Start session in {name}`. If it fails, Rift shows what it wrote to standard error. A command should start the session and exit, since Rift gives up on it after 30 seconds.

On Windows, `scripts/start-claude-session.ps1` opens a Windows Terminal window on the desktop of the user Rift runs as, in the repo, running `claude --remote-control`, with its tab titled by `-Title`. `-Prompt` gives the session something to do as it starts. The session is an ordinary interactive one: it is that window, and it appears in the Claude apps for Remote Control. A service can't open windows on a desktop itself, so the script registers a one-off scheduled task that runs in the user's signed-in session, then deletes it. It refuses a folder Claude Code has not been run in yet, whose trust prompt would wait on the desktop out of reach of Remote Control, and it fails when the user is not signed in.

```powershell
$env:RIFT_SESSION_COMMAND = '["pwsh", "-NoProfile", "-File", "<rift>/scripts/start-claude-session.ps1", "-Path", "{path}", "-Title", "{label}"]'
$env:RIFT_SESSION_LABEL = 'Claude - {name}'
```

### Serving other devices

`bun run prod` builds the app and starts the server. Other devices reach it through `tailscale serve`, which forwards from localhost:

```powershell
bun run tailscale && bun run prod
```

### When the server can't be reached

An installed app opens from its cached copy even when the server can't be reached, as when the computer running Rift is asleep or off the tailnet, Rift isn't running there, or Tailscale is off on the phone. Each screen then says so in place of what it would show, suggests what to check, and offers Try again. The client gives up on a request when it fails before any answer comes, when a proxy such as `tailscale serve` answers 502, 503 or 504 without Rift's `Server-Timing` header, or when the request has waited 2 seconds and the server then fails to answer `/api/health` within 5. `/api/health` does no work, so a slow endpoint on a server that still answers, such as History reading a commit of thousands of files on a loaded machine, is waited on however long git takes. Rift writes each answer whole once its work is done, so an answer whose body then brings nothing for 7 seconds is given up on too. A Files list already shown stays as it was last read, and says in place of its refresh time that the server couldn't be reached; its poll tries again every 3 seconds, so the list comes back by itself once the server answers. An open file whose changes the server didn't answer for keeps showing those it last had, with neither its changes nor the whole file offered to stage or unstage, and says so just above its bar, with Try again. From then until the file closes, the editor leaves that much room under its last line, and keeps the cursor clear of it.

A write the server didn't answer may have been made all the same, since giving up on a request doesn't stop the server. The client says so in the error banner, and reads afresh what the write may have changed: the list after a stage, unstage or commit, and, after a stage or unstage from the editor, the file's changes and the index's copy of it, in one request, which it hands over in place, as it would the write's answer. After a save it reads the file, and takes the save as made if the file holds the text sent; until it knows, the save goes on, and Save is not offered again. Edits the save didn't make stay unsaved in the editor, and kept as a draft.

### Access control

The server binds to `127.0.0.1` by default, and refuses to start if `HOST` names anything other than a loopback address: an address in `127.0.0.0/8`, `::1`, or `localhost`.

Rift checks every request, for the client as well as the API. First, its `Host` header must name a loopback host (`localhost`, an address in `127.0.0.0/8`, or `[::1]`) or one of the names in `RIFT_ALLOWED_HOSTS`, with or without a port. Anything else, or no `Host`, gets a 403. A web page that points its own domain at 127.0.0.1 can reach Rift from a local browser without passing through tailscaled, so it can send any header it likes, Tailscale's identity headers included. Only `Host`, which the browser sets to the page's own domain, gives it away.

Rift then sorts the request by how it arrived:

* A request with no proxy headers came straight from a process on this machine, such as the Vite dev server or a local browser. Rift allows it, since such a process can already read and write the files directly.
* A request with any proxy header (`x-forwarded-for`, `forwarded`, `via`, or any `tailscale-*` header, among others) came through a proxy. Rift allows it only if `tailscale serve` identified the caller, in `tailscale-user-login`, as one of the logins in `RIFT_ALLOWED_LOGINS`. Everything else gets a 403: Funnel requests, requests from tagged devices (which carry no identity), and requests from other logins. tailscaled replaces any identity header the caller sends, so the login cannot be forged through it.

The loopback binding is what makes it safe to trust requests without proxy headers. Bound to loopback, the server can be reached from another machine only through tailscaled, and everything tailscaled forwards carries proxy headers.

`RIFT_ALLOWED_LOGINS` is a comma-separated list of Tailscale logins, compared case-insensitively. When it is unset or empty, every proxied request is refused, so a deployment that omits it fails closed.

```powershell
$env:RIFT_ALLOWED_LOGINS = "you@example.com,partner@example.com"
```

`RIFT_ALLOWED_HOSTS` is a comma-separated list of the host names clients use to reach Rift through `tailscale serve`, compared case-insensitively. `tailscale serve` passes on the name the client used as `Host`, so list the machine's tailnet name. Each entry is a bare name or IPv4 address, and the server refuses to start if one has a scheme, port or path. When it is unset or empty, only loopback hosts pass, so every proxied request is refused.

```powershell
$env:RIFT_ALLOWED_HOSTS = "machine.example-tailnet.ts.net"
```

`RIFT_ALLOW_WRITES` decides whether Rift may change anything. Unless it is `1`, `true`, `yes`, or `on`, every request that would change the filesystem or a repository (saving a file, staging, unstaging, committing) gets a 403, from local callers as well as proxied ones. The switch treats every method other than `GET`, `HEAD`, and `OPTIONS` as a write. The client reads the setting from `/api/health` and disables its editing, staging and commit controls when writes are refused.

```powershell
$env:RIFT_ALLOW_WRITES = "1"
```

The server logs these settings when it starts, and logs each request it refuses.

Rift refuses a write from a page on another origin. Such a page can make the user's browser send a write that needs no CORS preflight, such as a form post, and tailscaled stamps it with the user's identity like any other request from their device. A browser marks each request to an HTTPS or loopback address with `Sec-Fetch-Site`, which no page can set, and a write gets a 403 unless it says `same-origin`, as from Rift's own pages. `same-site` and `none` are refused as well: `ts.net` is a public suffix, so every machine in a tailnet is same-site with every other, and `none` marks a request the user started directly, such as by typing an address, which is never a write. A browser that predates the header, or one reaching Rift over plain HTTP at an address other than loopback, sends no `Sec-Fetch-Site`, and its write is refused if its `Origin` names a host and port other than those in `Host`. A write with neither header came from something other than a browser, such as a script on this machine, and the other checks decide it.

Rift runs git with hooks turned off, so a commit made in Rift skips any checks a repository's hooks would make. A hook runs as the server's user, and some, such as the pre-commit framework's, run whatever commands a tracked file names; with hooks on, anyone allowed to save a file and commit could run any program on the server.

Rift reads every diff, whether staging slices it into patches, the editor draws a file's changes from it, or the History tab shows it, with external diff programs and textconv drivers turned off, in submodules as well, so no configured program runs in place of git's diff. The settings that would change what staging or History's viewer reads in a diff, such as colour and path prefixes, are overridden. The diffs staging and the editor read also have their context pinned, whatever `diff.context` or `GIT_DIFF_OPTS` says, and Rift applies its patches whatever `apply.whitespace` says, so the patches it stages are git's own. History's diffs follow the user's settings for context and diff algorithm. History also lists and shows commits without checking their signatures, as `log.showSignature` would by running `gpg.program`, `gpg.ssh.program` or `gpg.x509.program` on each signed commit.

With textconv drivers off, History shows a change to a file git takes as binary, such as one with a NUL byte in its first 8,000 bytes, as git's `Binary files … differ`, even where a driver would turn it into text, as Git for Windows' own attributes do for Word documents and PDFs. A file such a driver converts that git takes as text, such as an RTF document or a PDF with no binary data, shows as its raw text. Converting either means running a program that the repository's attributes pick, on files that may have come from anyone.

When a stage, unstage or commit fails, when git cannot read a diff that opening, staging or saving a file asks for, or when the file system refuses to write a file being saved, Rift passes on git's or the file system's explanation, such as `Unable to create '.git/index.lock': File exists`. A path in the repository is given relative to it, one in a root starts with the root's label, as repo names do, and the home directory is written `~`. A repository that the server's user does not own, which git refuses until `safe.directory` names it, answers with advice to add it there. Other failures don't pass on git's words: some, such as git failing to read the status, answer that the server failed, and others answer as though what was asked for were missing. The server logs whole each failure it passes on, and each refusal of a repository's ownership.

Every response Rift writes, refusals and errors included, forbids framing with `X-Frame-Options: DENY` and the `frame-ancestors 'none'` directive of its `Content-Security-Policy`, so another site cannot load Rift in a hidden frame and turn a user's taps into stages, commits and saves. Each also carries `X-Content-Type-Options: nosniff`, so the browser uses the type the server declares rather than guessing one from the body, and `Referrer-Policy: no-referrer`, so requests from Rift's pages send no `Referer`. Bun itself turns away a few malformed requests, such as `OPTIONS *`, with a bare 400 that Rift never sees.

The rest of the policy lets a page run only scripts from Rift's origin, load only that origin's stylesheets, images, manifest and service worker, and connect only to that origin, and it refuses everything else, such as fonts, frames, plugins, form submissions and `<base>` elements. The browser therefore refuses an injected inline script, or a load from another origin. Behind a sub-path, the origin is the whole host, so the policy admits other services on that host as well. Styles are the exception: CodeMirror adds the editor's styles to the page as a `<style>` element, so the policy allows inline `<style>` elements (`style-src-elem 'self' 'unsafe-inline'`) while still refusing `style` attributes. Markup injected into a page could restyle it, for instance to hide a control or move one under a tap, but could not make the page load anything from another origin. The policy does not govern navigation, so such markup could still send the page elsewhere through a link.

The headers are defined once, in the `shared` workspace. An installed app's service worker answers each launch with its cached copy of the page, which keeps the headers it was fetched with, so the client's build folds a hash of the headers into that copy's precache revision. A change to the headers therefore changes the worker. Chrome fetches the new worker after the app next opens, or anything else loads the page, a frame included; the worker caches the page afresh, and the page reloads itself onto it a few seconds into that load, which still starts on the old copy.

### Sub-path deployment

The client is built with a base path of `/rift/`, set by `base` in `client/vite.config.ts`. Rift therefore lives at `https://<host>/rift` rather than at the host root, leaving the root free for other services on the same machine.

`bun run tailscale` mounts it accordingly:

```powershell
tailscale serve --bg --set-path=/rift 13000
```

`--set-path` strips the prefix before forwarding, so the server still receives `/` and `/api/...` and needs no base-path handling of its own. Only browser-facing URLs know about the prefix: the Vite dev server proxies `/rift/api` to the API with the same prefix stripped, so development and production behave alike.

Changing the base path means changing it in three places that must agree — `base` in the Vite config, the `BASE` constant in `client/src/__tests__/pwa.test.ts`, and the `--set-path` argument in the `tailscale` script. The PWA tests fail if the first two diverge. Two development scripts assume it as well: the prefix `scripts/emulator-proxy.ts` strips, and the default `--client` address in `scripts/measure-speed.ts`.

Reinstall the PWA after changing the base path. An installed app keeps its original `start_url`, and its service worker keeps the scope it was registered with, so it will not follow the app to a new path. Uninstall it and clear the site data for the host before installing again.

Set `REPOS_ROOT` explicitly for production in the same way:

```powershell
$env:REPOS_ROOT = "C:\path\to\repos"
bun run prod
```

## Development

```powershell
bun check            # type check every workspace
bun run build        # type check, then build the server and client
bun run test         # run the server's tests, then the client's
bun lint             # lint (add --fix to fix problems)
bun fmt              # format (add --check to only check)
```
