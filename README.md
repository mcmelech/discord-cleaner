<div align="center">

# 🧹 Discord Cleaner

**Delete your own Discord messages, clean up friends and group DMs, and save your notes, from a Discord-style local web app or the command line.**

![Node.js](https://img.shields.io/badge/node-%E2%89%A522-339933?logo=nodedotjs&logoColor=white) ![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen) ![Tests](https://img.shields.io/badge/tests-node%3Atest-blue) ![Runs locally](https://img.shields.io/badge/runs-100%25%20locally-5865F2)

<img src="docs/screenshots/progress.png" alt="Discord Cleaner: the People list, the To clean panel and live progress per place and person" width="900">

</div>

> [!CAUTION]
> This tool uses **your user token** to act as you ("self-botting"), which is **against Discord's Terms of Service**. Your account can be limited or banned. Deleting is permanent. Use it at your own risk, and start with **Preview** on a small DM.

---

## Contents

- [Features](#-features)
- [Screenshots](#-screenshots)
- [Quick start](#-quick-start)
- [Using the web app](#-using-the-web-app)
- [Command line](#-command-line)
- [Reading saved chats](#-reading-saved-chats)
- [Closed DMs: the data package](#-closed-dms-the-data-package)
- [How it works](#-how-it-works)
- [Safety](#-safety)
- [Your files](#-your-files)
- [Project layout](#-project-layout)
- [Development](#-development)
- [FAQ](#-faq)

## ✨ Features

| Feature | What it does |
|---|---|
| 🗑️ **Delete your messages** | In any mix of DMs, group DMs, whole servers or single channels. Only *your* messages are touched. |
| 💾 **Save chats** | Exports a whole DM, group DM or channel (both sides, with its images and files) before anything is deleted: a raw `messages.jsonl` and a readable `chat.txt`. |
| 📖 **Read and search saved chats** | `npm run view` opens your saved chats in a Discord-style reader: scroll back through any chat, see who wrote how much, and search one chat or all of them (`from:name`, `in:all`). Read-only, offline, no token. |
| 🧺 **One selection, one Run** | Tick anything anywhere (people, groups, servers, channels, search results). The **To clean** panel shows only the actions that fit what you ticked, with counts, and one **Preview** and **Run…** for all of it. |
| 👥 **People cleanup** | A friend and your DM with them are one row. For each person: save the chat → delete your messages → remove friend → close the DM. Every step is optional; only saving and deleting are on at first. |
| 🚪 **Group cleanup** | Save the chat, delete your messages, then leave **silently** (no "left the group" message). A group you **own** is only deleted (everyone removed, then you leave) when you tick **Delete groups I own**. |
| 📝 **Save your notes** | Exports every private note you wrote on people's profiles to a readable text file. |
| 📦 **Closed DMs** | Load Discord's data package to find and clean DMs you closed long ago. |
| 🔎 **Find anything** | One search box (<kbd>Ctrl</kbd>+<kbd>K</kbd>) for DMs, groups, servers, channels and friends. |
| ⚡ **Fewer clicks** | *All people / All groups / All servers / Everything* buttons, and <kbd>Shift</kbd>-click to tick a range. |
| 📋 **See the plan first** | Before anything runs, one window lists every item with its steps, in the order they run. Deleting a group for everyone is shown first in red, and big runs ask you to type the number of things that can't be undone. |
| 📊 **Live progress** | A progress bar per place, repeat sweeps, a Stop button that stops right away, and the raw log under *Details*. |
| 🔄 **Always up to date** | Lists refresh about every 30 s and when you switch back to the tab, so a server you left disappears on its own. |
| 🛡️ **Gentle on your account** | Follows Discord's rate-limit headers, slows down before it's told to, adds random timing, and pauses during outages. |

## 📸 Screenshots

<table>
<tr>
<td width="50%"><img src="docs/screenshots/server.png" alt="A server's channels grouped by category, with a Whole server option"><br><sub><b>Servers:</b> tick the whole server or single channels.</sub></td>
<td width="50%"><img src="docs/screenshots/panel.png" alt="The To clean panel: people, groups and a channel ticked, with the actions for each kind and their counts"><br><sub><b>To clean:</b> everything you ticked, with only the actions that fit each kind.</sub></td>
</tr>
<tr>
<td colspan="2"><img src="docs/screenshots/plan.png" alt="The plan window: one line per item with its steps, a group deleted for everyone first in red, and a box to type the number"><br><sub><b>The plan:</b> nothing runs until you've seen exactly what will happen. <i>Cancel</i> is the default.</sub></td>
</tr>
</table>

## 🚀 Quick start

**Requirements:** [Node.js](https://nodejs.org) 22 or newer. Nothing to install: there are no dependencies.

1. **Download** this folder.
2. **Add your token.** Easiest: just start the app, and if there's no token yet it opens a page where you paste it. It's checked with Discord, then saved to `.env` for you. Or create a file named `.env` in the `discord-cleaner` folder yourself (the command line needs this):

   ```env
   DISCORD_TOKEN=your-token-here
   ```

   <details>
   <summary>How do I find my token?</summary>

   1. Open Discord **in your browser** (discord.com/app) and log in.
   2. Press <kbd>F12</kbd> to open the developer tools, then open the **Network** tab.
   3. Click any channel. In the list, click a request to `discord.com/api/...`.
   4. Under **Request Headers**, copy the value of `authorization`.

   **Treat it like your password.** Anyone who has it can fully control your account. Never paste it into a chat, a screenshot or a repository. If it leaks, **change your Discord password**: that gives you a new token and the old one stops working.
   </details>

3. **Start it.** On Windows, double-click **`start.bat`**. On any system:

   ```sh
   npm start
   ```

   Your browser opens the app. Keep the black console window open while you use it; closing it stops the cleaner.

## 🖱️ Using the web app

The layout works like Discord: **servers** on the left rail, **DMs or channels** in the next column, **People, Friends and Groups** in the middle, and **To clean** on the right.

1. **Tick what you want to clean**, anywhere: the sidebar, the *People*, *Friends* or *Groups* tab, a server's channels, or a search result (<kbd>Ctrl</kbd>+<kbd>K</kbd>). **All people / All groups / All servers / Everything** tick a whole kind. Everything goes into one selection, shown in **To clean**.
2. **Choose the actions** in **To clean**. Only the actions that fit what you ticked appear, with how many each applies to:
   - **People:** Save chat, Delete my messages, Remove friend, Close DM, Log my note. A friend and your DM with them are one person. Remove friend and Log my note apply to friends only; Close DM also closes open DMs with people who aren't friends (DMs closed long ago, from the data package, are already closed).
   - **Groups:** Save chat, Delete my messages, Leave quietly, and **Delete groups I own**.
   - **Servers & channels:** Save chat (single channels only, not whole servers), Delete my messages.

   Only **Save chat** and **Delete my messages** are on at first.
3. Press **Preview** to count your messages and list the steps. Nothing changes.
4. Press **Run…**, read the plan, and confirm. If 10 or more things can't be undone (friends removed, DMs closed, groups left, whole servers cleaned), or a group will be deleted for everyone, you type that number to confirm.
5. When it's done, the panel says what happened, with **Open chats folder** and **Clear ticks**.

**Order:** your messages in servers, channels and DMs you're not saving go first, then saved chats (each saved, then your messages deleted), then people, then groups. If **Save chat** fails for a chat, nothing else is done there.

**Saving chats:** each chat goes into its own folder under `chats/`. To only save, untick **Delete my messages**. **Open chats folder** in the top bar shows them.

**Groups you own** (marked **OWNER**): leaving one deletes it for everyone, so by default you stay in it. Tick **Delete groups I own** to remove everyone and leave, which deletes the group. Your messages there are skipped unless you also tick **Also delete my messages in groups I own**. Who owns a group is checked with Discord just before the plan; if it changes before the run reaches that group, the group is skipped.

**Notes:** press **Save my notes** in the top bar. You get a `notes-YYYY-MM-DD.txt` file.

| Shortcut | Does |
|---|---|
| <kbd>Ctrl</kbd>+<kbd>K</kbd> / <kbd>Ctrl</kbd>+<kbd>F</kbd> | Search everything |
| <kbd>↑</kbd> <kbd>↓</kbd>, <kbd>Enter</kbd> | Move through results, tick one |
| <kbd>Alt</kbd>+<kbd>Enter</kbd> | Open the result (e.g. jump to that server) |
| <kbd>Shift</kbd>+click | Tick or untick a range |
| <kbd>Esc</kbd> | Clear the search / cancel a plan |

## ⌨️ Command line

Everything the web app does with messages also works from a terminal:

```sh
npm run clean -- [id] [--skip id,id] [--full] [--dry-run] [--yes]
```

| Command | What it does |
|---|---|
| `npm run clean` | Clean **every** open DM, group DM and server you're in |
| `npm run clean -- 123456789012345678` | Clean one DM, group DM, server **or** channel |
| `npm run clean -- --skip 111…,222…` | Leave those servers / DMs alone |
| `npm run clean -- 123… --full` | Read the channel's whole history instead of searching (slower, misses nothing) |
| `npm run clean -- --dry-run` | List what would be deleted, delete nothing |
| `npm run clean -- --yes` | Don't ask before deleting (for scheduled runs) |

It always shows how many messages it found and asks `[y/N]` first, unless you pass `--yes`. If it crashes or you stop it, **run the same command again** and it resumes where it stopped.

To save chats (nothing is deleted):

```sh
npm run scrape -- <id> [<id>…]
```

Each id must be a DM, group DM or channel (not a server). Every chat is saved into its own folder under `chats/`.

`npm run view` opens your saved chats in the browser, with search (see [Reading saved chats](#-reading-saved-chats)). `npm run view -- --build` builds the offline reading pages for saves that don't have them yet (older saves) or whose pages are behind their `messages.jsonl` (if rebuilding them after newer messages failed, the error says so); `npm run view -- chats/<folder>` rebuilds one. Both only read the saved files: no Discord requests, no token.

## 📖 Reading saved chats

```sh
npm run view
```

Your browser opens your saved chats in a window laid out like Discord and the cleaner's app:

- **Left:** every saved chat, newest save first, with when it was saved and how many messages it has. **Find a chat** filters the list.
- **Middle:** the open chat, starting at its newest message. Scroll up for older ones; the very first message comes with a "This is the beginning…" header. Reply lines jump to the original. After a jump, **Jump to present** takes you back to the newest. Pictures, videos and audio show in the chat; other files are cards with a download link, never opened by the page.
- **Right:** the **members** of the open chat (everyone who wrote in it, with their message count). Click one to search their messages. While you search, the results take this place. In a narrower window the members are behind the **Members** button (people icon) next to the search box, and below 1000 px the results open over the chat and close when you jump to a message.

**Search** (<kbd>Ctrl</kbd>+<kbd>K</kbd> or <kbd>Ctrl</kbd>+<kbd>F</kbd>, top right) works like Discord's. Click into the empty box to see the search options. Type words to find messages and file names. `from:name` shows only one person's messages (`from:"two words"` for a name with a space; `from:name` with no other words lists everything they wrote). `in:all` searches every saved chat, and `in:this` only the open one; the **This chat / All chats** buttons above the results do the same. Results are newest first (grouped by chat when searching all of them), with the matching words highlighted. Click one, or use <kbd>↓</kbd> <kbd>↑</kbd> and <kbd>Enter</kbd>, to jump to that message. <kbd>Esc</kbd> clears the search.

- **Read-only and local:** it reads the `chats/` folder and nothing else. It never writes, never talks to Discord and needs no token. Like the cleaner, it listens on `127.0.0.1` only, with a random key at each start and a strict Content Security Policy.
- Unfinished saves (`.tmp` folders) aren't shown.
- Keep the console window open while you read; closing it stops the app.

**Offline pages:** every save also has `chat.html`, which you can open with your browser without starting anything. It looks like Discord: names, times in your computer's timezone, days, replies (click to jump to the original), mentions, formatting, spoilers (hover to reveal), and pictures, videos and audio that were saved. Long chats are split into pages of 5,000 messages (`chat.html`, `chat-2.html`, …) with links between them.

- **Fully offline:** the pages load nothing from the internet (no avatars, no Discord links to images) and contain no JavaScript. A strict Content Security Policy blocks anything else.
- **Other people's files** that a browser could run (`.html`, `.svg`, `.pdf`, …) are listed as text, never opened by the page. Pictures are shown by your browser like any other picture: if you don't trust a sender, check their files before opening them.
- `chat.txt` holds the same chat as plain text.

> [!TIP]
> To get IDs, turn on **Developer Mode** in Discord (*Settings → Advanced*), then right-click a server, channel or DM → **Copy ID**.

## 📦 Closed DMs: the data package

Discord only lists DMs that are still open in your sidebar. To reach the ones you closed:

1. In Discord: **Settings → Data & Privacy → Request all of my data**. Discord emails you a `package.zip`, which can take a few days.
2. In the app: **Load data package…** → pick the zip.
3. Your closed DMs and groups appear under **Closed** in the DM list.

The zip is read **in your browser**. Only the small channel-info files are opened, so your message history is never read or uploaded. The list is saved, so you only load it once.

## ⚙️ How it works

- **Finding messages:** Discord's search finds only your messages (`author_id`), 25 at a time. Each page searches strictly below the oldest message already seen (`max_id`), so it never hits search's ~400-page limit.
- **Repeat sweeps:** search can lag behind. After a pass, it searches again and keeps going without asking until a pass deletes nothing, up to 10 passes.
- **Saving a chat** reads it once, page by page. When a friend or group step deletes your messages afterwards, it uses that same read (no search, no second read), then checks only for messages newer than the save; those are added to the saved chat before they're deleted. Attachments are downloaded straight from Discord's CDN without your token, because their links expire; a file that's already gone is noted as missing in `chat.txt`.
- **Kept messages:** if one of *your* files couldn't be saved but may still be downloadable (Discord refused it, or its link isn't on Discord's CDN), that message is **not deleted**, and the friend or group step stops before unfriending, closing or leaving. Run it again later, or untick *Save chat* to delete them anyway. Files Discord says are gone (404) don't hold anything back.
- **Before anything irreversible** (leaving a group, removing a friend, closing a DM), it reads the **full chat history** instead of trusting search. If even one message couldn't be deleted, it doesn't leave or unfriend.
- **Rate limits:** it reads `X-RateLimit-*` headers per route, waits *before* a limit is hit, honours global limits, doubles its delay after a `429` and eases back afterwards, and adds ±25% random timing.
- **Undeletable messages** (system messages, archived threads, lost access) are skipped. Once a thread turns out to be archived, the rest of its messages are skipped without retrying.

## 🛡️ Safety

| Risk | What the cleaner does |
|---|---|
| Deleting the wrong thing | Shows a plan with counts first; only *your* messages are ever deleted; only places from Discord's own lists are accepted |
| Approving something other than what runs | The plan is built by the cleaner itself from its own lists, not by the page, and asked once before anything can't be undone; big runs need the number typed |
| Deleting a group for everyone by accident | Only with **Delete groups I own** ticked; ownership is checked with Discord before the plan and again before leaving, and a group whose owner changed is skipped; only real group DMs are ever left |
| Stopping halfway through emptying a group | Stop waits until every member has been tried, then stops before leaving |
| Other websites or apps poking the local server | Listens on `127.0.0.1` only; every request needs a random key created at each start; the `Host` header is checked; strict Content Security Policy |
| Your token leaking | It stays on your PC, is never sent to the page, and is never written to logs |
| Crashes mid-run | The CLI saves progress after every page and resumes; files are written atomically |
| A saved chat's folder locked by Windows | A save is written to `<folder>.tmp` and renamed when complete. If an error says Windows kept it locked, the `.tmp` folder holds the complete save: just rename it without `.tmp` |
| Switching accounts | A progress file remembers its account and refuses to resume under another token |

## 🗂️ Your files

Everything personal stays in the `discord-cleaner` folder and is ignored by git:

| File | What |
|---|---|
| `.env` | Your token |
| `.clean-*.json` | CLI progress, so a stopped run can resume. Deleted when a run finishes |
| `.package-dms.json` | Closed DMs found in your data package |
| `notes-YYYY-MM-DD.txt` | Your exported notes |
| `chats/<id>-<time>/` | Saved chats: `messages.jsonl` (Discord's raw messages), `meta.json` (name and time of the save), `chat.html` / `chat-N.html` (pages to read it in a browser), `chat.txt` (readable, oldest first) and `files/`. They contain **other people's messages** too: keep them private |

## 🧱 Project layout

```
discord-cleaner/
├── src/
│   ├── ui.html                    # the web app
│   ├── reader.html                # the saved-chats reader (npm run view)
│   ├── assets/
│   │   ├── styles/
│   │   │   ├── ui.css
│   │   │   └── reader.css
│   │   └── scripts/
│   │       ├── ui.client.js       # app logic in the browser
│   │       ├── reader.client.js   # the reader in the browser: chats, paging, search
│   │       ├── package.js         # data-package zip reader (browser + tests)
│   │       └── pick.js            # selection and search helpers
│   └── backend/
│       ├── api.js                 # Discord HTTP client: retries, rate limits
│       ├── clean.js               # the cleaning engine, friends, groups
│       ├── account.js             # lists, channels, notes
│       ├── scrape.js              # saving chats (and npm run scrape)
│       ├── viewer.js              # chat.txt and the offline chat pages (npm run view -- --build), the message renderer
│       ├── reader.js              # local read-only server for saved chats and search (npm run view)
│       ├── cli.js                 # command line
│       └── ui.js                  # local web server
├── test/                          # node:test suites + a fake Discord
├── docs/screenshots/
├── start.bat
└── package.json
```

## 🧪 Development

```sh
npm test
```

The tests run against a fake Discord and a fake clock: no network, no token, and a few seconds in all. They cover search paging and repeat sweeps, saving chats and their files, rate limits and Stop, resume after crashes, friend and group flows, the local server's security checks, the data-package reader, the offline chat pages, and the saved-chats reader (its key and host checks, paging, search and file serving).

## ❓ FAQ

<details>
<summary><b>Will I get banned?</b></summary>

It's possible: self-botting is against Discord's Terms. The cleaner keeps a low, human-looking pace and respects every rate limit, but no tool can promise safety. Big runs carry more risk than small ones.
</details>

<details>
<summary><b>Can it delete other people's messages?</b></summary>

No. It only deletes messages you wrote. The one exception is by design: deleting a group you **own** removes everyone, so nobody (including the other members) can open that chat anymore.
</details>

<details>
<summary><b>Why does the count say "up to"?</b></summary>

Discord's search count includes system messages (pins, calls…), which can't be deleted. The real number deleted is usually a little lower.
</details>

<details>
<summary><b>Can it clean servers I already left?</b></summary>

No. Discord doesn't let you access them anymore. Group DMs you've left can't be cleaned either.
</details>

<details>
<summary><b>Does it remove my reactions?</b></summary>

No. Discord's search can't find reactions.
</details>

---

<div align="center">
<sub>Not affiliated with or endorsed by Discord Inc. Use at your own risk.</sub>
</div>
