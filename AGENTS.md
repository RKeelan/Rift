# AGENTS.md

Read `README.md` first for the product overview, environment behaviour, and the standard development commands.

## Repository Guidance

- Give every endpoint that changes a file or a repo a method other than `GET`, `HEAD`, or `OPTIONS`. The `RIFT_ALLOW_WRITES` switch refuses requests by method, so a mutating `GET` would bypass it.
- Start git from the server only through `runGit` (`server/src/runGit.ts`), which turns the repository's hooks off (see Access control in `README.md`). A git started any other way runs them.
- Read every diff with arguments built by `plainDiffArgs`: `diffArgs` or `trackedDiffArgs` for one that staging slices into patches or the editor draws a file's changes from, and `commitDiffArgs` for a commit's diff in History. Apply patches through `applyToIndex` (all in `server/src/routes/git.ts`). `plainDiffArgs` turns off external diff programs and textconv drivers, which would run a configured program in place of the diff, and overrides the settings that change what staging or History's viewer reads in a diff, such as colour and path prefixes; `diffArgs` also pins the context, which staging's patches depend on.
- List commits through `gitLog` (`server/src/gitOutput.ts`), whose arguments keep `log.showSignature` from running a signature program and printing its verdict among the commits.
- Send an error's own text to the client, whether git's, the file system's or any other, only through `failureRefusal` (`server/src/failure.ts`), which logs the error whole, leaves out git's command, and shortens the absolute paths that git and the file system give, which are hard to read on a phone.
- Send every client request whose answer the client waits on through `serverFetch` (`client/src/serverFetch.ts`), or `useApi`'s `request`, which uses it. It gives up on a request once the server stops answering, and rejects with a `NoAnswerError`, so that no screen waits forever on a computer that has gone to sleep (see When the server can't be reached in `README.md`). Show a read's `NoAnswerError` in place of what it would have loaded, with `LoadFailure`, and after a write's, read afresh whatever the write would have changed.
- Put a rule that the server and the client must both follow, such as which line a deleted line is staged with, in the `shared` workspace rather than writing it twice. Its package exports its TypeScript source, which Bun and Vite load directly, so it has no build step. The server's `dev` script starts `bun --watch` from the repository root because Bun watches only files under its working directory, and a change to `shared` has to restart the server.
- Validate API changes with tests, and UI changes in the real client on Android (see Testing on Android).
- Hold every change to the speed requirements, and measure one that could slow an interaction (see Speed requirements).
- Run `bun run lint`, `bun run format:check`, `bun check`, and `bun run test` before handing work off.
- The repository tracks bugs and planned work as GitHub issues. Open an issue for a bug or follow-up found during a task, such as a review's out-of-scope finding, rather than leaving it in a note.

## Testing on Android

Rift's users reach it from Chrome on Android, so that is where a UI change has to work. The on-screen keyboard, touch selection and the visual viewport all behave differently there than in desktop Chrome, and bugs in them pass unit tests and desktop checks alike. When the machine has the Android emulator, test in its Chrome; desktop Chrome at phone width (360px and 412px) is the fallback.

- Start the emulator with `-no-audio`, and with `-no-window` to keep it off the host's desktop. A headless emulator still opens an audio stream to the host, which makes the host's speakers pop while it runs.
- The emulator cannot resolve tailnet names. Run `bun scripts/emulator-proxy.ts`, which serves the deployed Rift under `/rift/` on `127.0.0.1:13001`, then `adb reverse tcp:8080 tcp:13001`, and open `http://localhost:8080/rift/` in the emulator's Chrome.
- Drive it as a person would: `adb shell input` taps, swipes and key events, and the on-screen keyboard for typing. Record with `adb shell screenrecord`.
- To measure layout and scrolling, forward Chrome's DevTools socket with `adb forward tcp:9222 localabstract:chrome_devtools_remote` and attach a CDP client, such as Playwright's `connect_over_cdp`. Sample positions frame by frame before deciding what causes a jump.
- Exercise changes in a scratch repository under one of the roots, never in a real one, and check staging with `git diff --cached`.
- Leave the emulator's other apps and their data alone. Never take control of the host's desktop windows or keyboard to reach a browser.

## Android UI Guidelines

Follow Android's UI guidelines by default, and depart from them only where a decision has been made to, recorded below. In particular:

- Make every touch target at least 48dp square, which is 48 CSS pixels ([Android accessibility](https://developer.android.com/guide/topics/ui/accessibility/apps)).
- Set text meant for reading, such as the editor's, at Material 3's Body Large size of 16sp, which is 16 CSS pixels ([Material 3 type scale](https://m3.material.io/styles/typography/type-scale-tokens)).

Decided departures:

- Line-picking targets are only a line tall (24px), because a target per line could be 48px tall only if every line were. To make up for it, a changed line's number picks it as well as its 36px-wide gutter cell. The number also covers for the cell under a selection: Chrome on Android takes touches for a selection's start handle over a box wider than the handle it draws, so a selection that starts near the beginning of a line covers the cell of the line below, but not its number. A deleted line has no number, so its cell can be covered. Padding the text clear of the handle would cost about 27px of width, so the layout leaves it.

## Speed requirements

The requirements are on the UI, as a user experiences it on a phone: every interaction should answer so quickly that the wait goes unnoticed. Rift is used from Chrome on Android phones, as an installed PWA, over Tailscale to the server machine, so each figure holds on a phone, with its network hop and its CPU included. Each is a 90th percentile.

* Every interaction shows its result within 100 ms of the finger lifting, the long-standing limit for a response to feel instantaneous ([Nielsen](https://www.nngroup.com/articles/response-times-3-important-limits/)). Opening a file is done once its changes are marked and the Stage strips above them can act. Staging, unstaging and saving are done once the editor shows the new state and its strips can act again.
* An interaction that needs nothing from the server—picking a line, typing, moving between changes, the Unstaged/Staged switch, switching between repos' tabs, going back to the list—draws its result within 50 ms. Chrome's RAIL model gives input handling 50 ms so that the result reaches the screen within 100 ms even when the input arrives while the page is busy ([RAIL](https://web.dev/articles/rail)).

Times run from the finger lifting, or the key going down, to the end of the main thread's work on the frame that first draws the result. The display shows that frame a refresh or two later.

### Meeting them

Nothing below is a requirement in itself. Each is a way to keep an interaction within its time on a phone, and a change that meets the requirements another way needs none of them.

- Wait on at most one round trip to the server: send the requests an interaction needs together, or as one. Each further round trip adds another hop over the network, which no work on the server can shorten.
- Keep each endpoint the client waits on within about 50 ms on loopback on the server machine, writes included, which leaves the rest of the 100 ms for the hop and for Chrome to handle the response and draw it.
- Draw what the client already knows without waiting for the server, and fetch or build ahead what the next tap will need, as the Unstaged/Staged switch keeps both sides of a file built, and the Files list loads the editor's code and its changed files' languages while it is idle.

### Where the server's time goes

The server runs each git command as a process of its own, through `runGit` (`server/src/runGit.ts`), and starting a process is slow on Windows. On the server machine in October 2026, `git --version` took about 12 ms from start to exit while the machine was otherwise quiet, each git command added about 14 ms to an endpoint, and a loaded machine multiplied that up to sevenfold. The runner keeps each start as cheap as it can:

- It starts the real `git.exe` in `<Git>/mingw64/bin`. The `git` on Windows' PATH is Git for Windows' launcher in `cmd`, which starts the real one in turn, so each command would start two processes: the launcher took 20 ms to answer `git --version`, the real `git.exe` 12. The runner gives git the PATH the launcher would, with `mingw64/bin` and `usr/bin` in front, so that filters and credential helpers find Git for Windows' tools.
- It does not set `windowsHide`, which would give each process a console host of its own, at about 9 ms more a process. Without it, `node:child_process` and `Bun.spawn` start git in the same time.
- It finishes as soon as git's output pipes close, and waits at most 50 ms past git's exit when a process git started, such as a filter's background job, still holds them. simple-git, a common library for running git, waits a further 50 ms (62 on Windows, whose timers tick every 15.6 ms) after any command that prints nothing, such as `git apply --cached` or an empty diff.

An endpoint needs to know that the directory is a repository, and one that names a file also needs the repository's top level. `locateRepo` (`server/src/gitRepo.ts`) answers both with a stat of `<directory>/.git`, and takes the directory as the top level, since Rift lists only the immediate children of a root. A directory without its own `.git`, such as a subdirectory of a repository, is put to git, at two processes. A `.git` that git refuses passes the stat, so an endpoint whose git command fails asks git whether that is why, and if so answers `NOT_GIT_REPO`. So `/api/git/diff`, `/api/git/base-content`, `/api/git/status` and `/api/git/log` start one process and answer in about 16 ms on loopback, staging or unstaging a whole file two and about 31 ms, staging or unstaging by line six and about 51 ms, and committing four. A stage or unstage by line reads its diff and applies the patch, then reads the status and the file's new context, its two diffs and the index's copy, four processes at once, so that its answer is all the client needs to draw both sides of the file. The first stage of a file that has nothing staged reads HEAD's copy as well, for the staged side it builds. Opening a file sends one request, `/api/git/open`, which reads what the sides it opens show, at once: the file, the index's copy and the unstaged diff for the working tree, two processes and about 18 ms for a file with unstaged changes alone, and HEAD's copy and the staged diff as well for the index, four processes and about 23 ms for one with changes of both kinds. `/api/health?repo` still asks git, since the client takes its answer as the authority on whether a folder is a repository. Reading a file from `/api/files/content` starts none and answers in about a millisecond. Saving one from the editor writes it, then reads the status and the file's diff at once, two processes and about 19 ms, so that its answer is all the client needs to draw the file's changes again; an untracked file's diff, against nothing, waits for the status to say it is untracked, a third process after those two.

### Measuring speed

`scripts/measure-speed.ts` times the running service from the server machine, 20 times each by default, and reports the median and the 90th percentile. Its client mode needs `scripts/emulator-proxy.ts` running:

```powershell
bun scripts/emulator-proxy.ts
bun scripts/measure-speed.ts --repo <root>/<scratch repo>
```

- `--mode server` times each endpoint the client waits on, straight to `127.0.0.1:13000`.
- `--mode spawn` times starting git from Bun, through the launcher and directly, with `node:child_process` and with `Bun.spawn`.
- `--mode client` drives headless Chrome at a phone's width through the proxy: opening a changed file from the Files list, picking a line, staging a change from its strip, the switch, unstaging a change from its strip, going back to the list, opening the Files tab from the History tab, typing, and saving. With `--other-repo <root>/<scratch repo>`, it opens that repo in a second tab, and times switching tabs with a file open as well.
- `--mode device` times the same interactions in Chrome on an Android device, as described below, `--other-repo` included.

Without `--mode` it runs the first three. It stages, unstages and saves one file in the repo named, one with unstaged changes in two or more places and nothing staged (`--file` chooses it), then puts the file and its index entry back as they were, so name a scratch repository. `--runs` sets the count, and `--cpu-slowdown 4` runs Chrome's CPU four times slower.

Every `/api` response carries `Server-Timing: app;dur=<ms>`, the server's time from the request's arrival to its headers being written. A response to a request that ran git adds `git;dur=<ms>;desc="<n> processes"`, the time its git processes took, summed. In client and device modes, the API report lists the server's time under each endpoint, git's part of it, and the overhead: DevTools' time for the request less the server's, which is what the network, the browser and the service worker add. The script reads the header from DevTools' Network events, because Resource Timing leaves `serverTiming` empty for requests the service worker answers.

The requirements hold on a phone, and the server and client figures leave out its network hop and its slower CPU, so they are a floor: a requirement missed on the server machine is missed on a phone too, but one met there may still be missed on one. `tailscale ping <phone>` from the server machine times the hop.

#### On an Android device

Device mode runs on the server machine, like the others, and drives a device attached to that machine's adb, sending each tap and key through Android's own input pipeline with `adb shell input`:

```powershell
bun scripts/measure-speed.ts --mode device --serial <serial> --client <rift url> --repo <root>/<scratch repo>
```

- `--serial` names the device as `adb devices` lists it. Every adb command the script runs names it, so no other attached device is touched.
- `--client` is Rift's address as the device reaches it.
- `--adb` gives adb's path, when adb is not on the PATH or under `ANDROID_HOME` or `ANDROID_SDK_ROOT`.

Open Rift on the device first, in a Chrome tab or the installed app, and leave it in the foreground with no unsaved edits. The script forwards Chrome's DevTools socket, which the installed app shares, and attaches to that page. It will not open a page itself, because on a phone a page opened over DevTools stays in the background and the taps would land on whatever is showing, and it will not start on a page with unsaved edits, because it navigates the page. It maps the page's CSS pixels to the screen's by tapping twice on a layer it lays over the page, which takes both taps and does nothing with them, and it taps only elements a finger could reach on screen.

Each figure runs from the input event's `timeStamp`, which Android sets when it takes the touch or key, so the time adb spends delivering the input is left out. Chrome keeps that timestamp on the same monotonic clock as `performance.now()`, and the script checks each one: it has to fall after the script began watching for the result and before the page's first handler ran. The report also gives the time from the timestamp to that handler, and adb's delivery time.

When the run ends, or fails, or is stopped with Ctrl+C, the script puts back the page's URL and its `localStorage`, which holds the selected repo and any drafts, closes the on-screen keyboard if it is up, and puts the file and its index entry back.

- For the emulator, run `bun scripts/emulator-proxy.ts` and `adb -s <serial> reverse tcp:8080 tcp:13001`, open `http://localhost:8080/rift/` in its Chrome (see Testing on Android), and pass that address as `--client`.
- For a phone, turn on USB or wireless debugging, check that `adb devices` lists it, open Rift at the address it normally uses, and pass that address as `--client`. It has to stay unlocked, with Rift in the foreground, until the run ends.

A device run sends taps and key presses to the device for several minutes, so run it on someone's phone only once they have agreed to it.

Only a phone's figures show a requirement met, because only they include a phone's network hop and its CPU. The emulator, like the server machine, gives a floor.

## Deployment

Rift runs continuously from a prebuilt bundle, so editing source does not change what the running server serves. Rebuild and redeploy as soon as a task is complete, before asking for approval to commit — every change is tested on a phone, and a change that is not deployed cannot be tested:

- Run `bun run build`, then restart the `Rift` Windows service (`nssm restart Rift`)
- Confirm the restart in `%LOCALAPPDATA%\Rift\rift.out.log`; NSSM rotates the log on each start
- The service is managed by NSSM, and its environment—roots, host, port, and access settings—lives in the service configuration outside the repo. Change deployment settings there, not here

Deploying uncommitted work is expected, so the running bundle often reproduces no commit. Rebuild after every later change, including anything that comes out of review, so the deployment never lags the working tree.

## Dependency Management

Always pin dependencies to exact versions — no `^`, `~`, or bare package names. `exact = true` under `[install]` in `bunfig.toml` makes `bun add` pin automatically. `bun.lock` must be committed.

The root `package.json` overrides `@codemirror/state`, `@codemirror/view`, and `@codemirror/language`, so every CodeMirror package shares the client's copy; without them, bumping the client's pins leaves the language packages on the old version, and two copies of `@codemirror/state` break the editor. The overrides decide what is installed, and Dependabot bumps only the client's pins, so raise the overrides to match on the Dependabot branch. A client test fails while they disagree.
