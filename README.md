# ServerDeck

Start, stop and watch all your development servers from one window, on Windows, macOS and Linux.

![ServerDeck with 23 servers in three groups on the left and the log of the selected server on the right](docs/images/servers.png)

- [Find and add projects](#find-and-add-projects) without typing commands
- [Start in the right order](#start-in-the-right-order), for example the database first
- [Solve port conflicts](#solve-port-conflicts), missing packages and crashes
- [Share a site](#share-a-site) with your phone or anyone on the internet, protected by a code
- [See memory and CPU](#see-memory-and-cpu) of every server
- [Let an AI app manage it](#let-an-ai-app-manage-it)
- [Move your list](#move-your-list) to another computer

## Find and add projects

Press **Choose folder** and pick the folder with your projects. Tick the ones you want and add them.

![Projects found in a folder, each with its type, port and start command](docs/images/find-projects.png)

ServerDeck recognises `.claude/launch.json`, Node.js, Django, Laravel, PHP, Rails, Docker Compose, Hugo, Jekyll, Go, Rust and plain HTML folders. For anything else, press **+** and enter the command you would type in a terminal. The programs themselves (Node, PHP, Python and so on) must be installed.

If the packages of a project are missing, ServerDeck offers to install them with npm, pnpm, yarn, bun, Composer or pip. Python packages go into a `.venv` folder in the project.

## Start in the right order

![Settings of a server that starts after another one](docs/images/server-settings.png)

If a server needs another one, choose that one under **Start after**. ServerDeck starts it, waits until its port answers, and then starts the server. **Stop all** goes the other way round. Servers in one group can be started and stopped together.

With **Restart after a crash**, a server is started again up to 3 times in a row. If a server crashes while the window is not in front, you get a notification.

## Solve port conflicts

![Question what to do about a port that another server uses](docs/images/port-taken.png)

If a port is taken, ServerDeck tells you by which program. It can stop that program, or start your server on another port and change its command to fit. Projects that call the old address have to be changed by you.

## Share a site

Start the server and open its **Share** tab. Each link comes with a QR code and an 8-character code. Your projects need no change.

![Share tab with one link for the same Wi-Fi and one for the internet](docs/images/share.png)

Visitors see nothing of your site until they enter the code:

<img alt="Page on a phone that asks for the 8-character code" src="docs/images/visitor.png" width="260">

| | Same Wi-Fi | Internet |
| --- | --- | --- |
| For | your phone and other devices in your network | anybody, anywhere |
| Link | the address of this computer, `http://192.168…` | `https://….trycloudflare.com` |
| Encrypted | no, use it only in a network you trust | yes |
| Needs | nothing | internet, and Cloudflare's program `cloudflared`, which ServerDeck downloads once and checks |

- Nothing of the site is sent before the right code is typed. After 5 wrong codes a visitor has to wait 15 minutes.
- **New code** sends everybody out. Every share has a new link and a new code.
- Sharing ends when you stop it, when the server stops, or after 8 hours.
- Hidden project files such as `.env` and `.git` are never sent.
- Whoever has the link and the code can use the site as you can. Share the code only with people you trust.
- The free Cloudflare tunnels are for tests: at most 200 requests at a time, and no server-sent events (SSE).
- The Wi-Fi link ends when the computer leaves the network. Devices from other networks are cut off.
- Browsers allow the camera, the location and some other functions only on encrypted pages. Use the internet link to test those on a phone.
- If a phone cannot open the Wi-Fi link, allow ServerDeck in the firewall. Windows asks for this the first time. Guest networks often keep devices apart.

## See memory and CPU

![Table with memory, CPU and processes of the running servers](docs/images/memory.png)

CPU is the share of the whole computer. Servers in Docker are included if they are started with `docker compose`. ServerDeck measures only while its window is visible.

## Let an AI app manage it

![AI access page with a Connect button for each AI app](docs/images/ai.png)

Open **AI access** and press **Connect** next to your AI app. ServerDeck knows Claude Code, Claude Desktop, opencode, Antigravity, Cursor, VS Code and Codex, and shows the ones it finds. For every other app with MCP support, copy the settings under **Other apps**.

Then write to it, for example: “Add all projects in D:\Projects to ServerDeck, start the blog and share it.” It can list, find, add, change, remove, start, stop, restart and share servers, install their packages, move them to another port, see their memory and CPU use and read their logs. ServerDeck must be open.

- AI access is off until you connect the first app. The switch on the same page turns it off for all of them.
- Only programs on this computer that have the secret key can connect. Web pages cannot.
- A connected AI can add and start any command, so connect only apps you trust.
- The AI sees the names of environment variables, not their values.
- Before ServerDeck changes the settings file of an AI app, it keeps a copy that ends with `.before-serverdeck`.
- With the portable `.exe` or the AppImage, Claude Desktop also needs Node.js.

The MCP server is at `http://127.0.0.1:7391/mcp` (or the next free port) and speaks the versions 2024-11-05 to 2026-07-28.

## Move your list

**Settings > Export** saves all servers in a file, **Import** reads it on the other computer. If the projects are in another place there, press **Locate projects** and choose the folder that contains them. ServerDeck corrects the folders and the paths in the start commands.

- The values of environment variables are not in the file, only their names. ServerDeck shows which ones to fill in.
- Start commands are exported as they are. If one contains a password, ServerDeck warns you.
- The projects themselves are not in the file.
- Imported servers never start by themselves. Import only lists from people you trust.

## Updates

ServerDeck looks for a new version when it opens and every 6 hours, downloads it and installs it when you quit. **Update** at the bottom left installs it at once: ServerDeck restarts, and so do the servers that were running. The switch is in the settings.

- Only versions signed by KrazePlanet are installed.
- The portable `.exe` and the AppImage are replaced in their place and keep their file name.
- On macOS and with the `.deb` package, ServerDeck tells you about a new version and opens the download page.

## Good to know

Closing the window keeps the servers running; ServerDeck stays in the notification area. Quitting stops them. Servers that Docker runs in the background go on.

The list is saved in `servers.json`:

| System | Folder |
| --- | --- |
| Windows | `%APPDATA%\ServerDeck` |
| macOS | `~/Library/Application Support/ServerDeck` |
| Linux | `~/.config/ServerDeck` |

## Work on it

```
npm install
npm start            # open the app
npm test             # the engine
npm run test:app     # the window
npm run screenshots -- FOLDER  # the pictures on this page, with the servers of that folder
npm run build:win    # .exe files in dist/ (build:mac on a Mac, build:linux on Linux)
```

### Publish a version

Once, before the first release:

1. Create a public GitHub repository for the finished files. The source code does not have to be in it.
2. Run `node build/release.js setup OWNER/NAME`. This makes the secret key in `.serverdeck` in your home folder and enters the page and the public key in `package.json`.
3. Keep a copy of the secret key in a safe place. If it is lost, installed copies accept no new version.

For every version:

1. Raise the version: `npm version 1.0.1 --no-git-tag-version`
2. Run the tests and build. Put the files of the other systems into `dist/` too.
3. Run `npm run release`. It signs the files and lists what to upload.
4. On GitHub, draft a release with the tag it names, upload the files, and publish it when all are there.

`.github/workflows/build.yml` builds all three systems on GitHub. It works when this folder is its own repository.

| Folder | Content |
| --- | --- |
| `src/core` | starting and stopping, ports, finding projects, sharing, updates, the saved list |
| `src/mcp` | access for AI apps |
| `src/main` | the desktop window and tray |
| `src/ui` | what you see |
| `build` | icon, release and screenshot scripts |

© 2026 KrazePlanet. All rights reserved.
