# Bring your own MCP servers

Open **Plugins → MCP servers → Add server** to give your bots tools from an
MCP server you trust. A server is one of two things:

- **Run a command** — a local stdio server. Add the executable, put each
  argument on its own line, and add any environment variables as `KEY=value`.
- **Connect to a URL** — a remote server. Paste its address and, if it needs
  a token, add it as a header (`Authorization: Bearer …`, one header per
  line). Most servers speak **Streamable HTTP**; pick **SSE** only for an
  older server that documents the `/sse` endpoint.

Hattera saves a new server switched off. Use **Test** to start the command
(or connect to the address), complete the MCP handshake, and see the tools it
advertises. Then turn it on. Your bots can use it on their next task;
no app restart is needed.

Every bot can use a new server, also the bots you make later. **Which bots may
use it?** in the add form and under **Paste config** lets you leave bots out,
and **Choose bots** on a saved server changes them later. **Bots you add later**
is a choice of its own there: switch it off as well when only the bots you see
should have the server. An archived bot keeps the servers it had. A bot's own **Tools →
Access → MCP servers** shows and changes the same choice from the bot's side.
Bots that the Chief of Staff makes, and imported or restored ones, start
without servers, and a server that a bot added is given to none: choose there.

Tokens for URL servers go in headers, never in the address.

### Apps that connect directly

**Notion, Linear, Sentry, Jira, Todoist and Whop** have a working **Connect**
button under **Plugins**, with nothing to set up first: no API key, no command
line tool and no Composio account. Hattera uses the app's own hosted MCP server
and opens the app's sign-in in your browser. After you approve, it lists the
app's tools once and then switches the connection on. A first setup that was
cancelled or failed stays off, and **Connect** tries again with the same entry.
Renewing a sign-in that ended works the same way: if the app then shows no
tools, its connection is switched off until **Connect** succeeds.

Once an app is connected, every bot can use it, in chats, rooms and routines.
**Choose bots** on its card limits it, and a bot's next task uses the choice. The app also
appears in the **Connected** filter. **Disconnect** switches the connection
off and signs out; the entry stays, so you can connect again. A server you added
yourself at the app's official address is recognized rather than added twice,
whatever you named it.

If you use Composio, an app you connected through it keeps that card, and **Use
Composio for this app** on the other cards offers that way instead.

PostHog, Stripe, Airtable and Zapier have the same button. Zapier documents this
sign-in only for the clients on its own list; if it refuses Hattera, add Zapier as a
server of your own with a token from mcp.zapier.com.

**GitHub, Slack, HubSpot, Asana, Dropbox, X, Gmail, Google Calendar, Google Drive,
Google Docs and Google Sheets** have a **Connect** button too, after one step of your own: they only sign
in apps that were registered with them. The **i** beside the name shows what to do,
see [GitHub](#github), [Slack](#slack), [HubSpot, Asana, Dropbox and
X](#hubspot-asana-dropbox-and-x) and [Google](#google).

The list is [`src/lib/direct-apps.ts`](../src/lib/direct-apps.ts). An app can be
on it when its server lets Hattera register itself for the sign-in, or when the
person can register an app there; then its row has the steps.

Jira's sign-in is Atlassian's: which of its products and sites a bot can reach
is what you approve there. Whop currently requests admin access across
businesses your Whop account can manage, and its own consequential-action
confirmations still apply. See the
[official Whop MCP documentation](https://github.com/whopio/whop-mcp-server).

### Servers that ask you to sign in

Some URL servers take no token; they want you to sign in with your browser
(OAuth). When **Test** gets an HTTP 401 that points to the server's sign-in
details (RFC 9728 protected-resource metadata, then the authorization
server's own metadata), the server shows **Needs sign-in** and a **Sign in**
button. Sign in opens the provider's page in your browser, which returns to
Hattera when you approve. The server then shows **Signed in**, and Test
lists its tools.

- **Which servers work.** The authorization server must support PKCE with
  S256. If it lets apps register themselves (dynamic client registration),
  Hattera registers a fresh app for each sign-in. If it only accepts an
  app registered in advance, add that app as described below. A 401 without
  sign-in details keeps the old message: check the address and headers.
- **Where you can sign in.** Anywhere you use Hattera: on the computer
  it runs on, or in a browser on another computer (My Cloud, a hosted
  workspace, a server of your own). See below.
- **Bots never sign in.** A server that needs sign-in is left out of every
  turn until someone signs in from this page. A signed-in server gets
  `Authorization: Bearer …` in place of any `Authorization` header you set,
  so every engine that reaches URL servers can use it.
- **Tokens are kept apart.** They live in `~/.openmausbot/mcp-oauth.json`
  (owner-only), never in `config.json` or an API response, and are left out of
  workspace backups. They belong to the server's address: changing the
  address or removing the server drops them. **Sign out** revokes them when
  the server offers that, then forgets them. For Google's apps, which share
  one registration, see [Google](#google).
- **Refresh.** A token is refreshed shortly before it expires. If the server
  refuses the refresh, the server goes back to **Needs sign-in**.

#### Signing in from another computer

On the computer Hattera runs on, your browser returns to it at
`127.0.0.1`. In a browser on another computer that address is your own
computer, where Hattera is not, so sign-in comes back another way:

- **Over https (My Cloud, a hosted workspace, a server behind https).** When
  the server lets apps register themselves, your browser returns to the
  address you are using Hattera at, at `/mcp-oauth/callback`, and the tab
  says **Signed in. You can close this tab and return to Hattera.** Nothing
  to copy. Whop works this way. The address is the server's public address
  (a Cloud or hosted workspace's own, a connected domain, or `OMB_PUBLIC_URL`)
  when you are on it, or the https address your browser is on when none is
  set. If you reach the server at an https address it does not list, sign-in
  returns to its listed public address instead.
- **Otherwise, paste one address.** For an app registered in advance (it
  always returns to its registered `127.0.0.1` address), a server that will
  not register Hattera for your https address, or a server reached over
  plain http, the sign-in panel says: *After you approve, your browser shows a
  page that can't load. Copy that page's full address and paste it here.* Copy
  the **entire URL from the address bar**, paste it into **Redirect URL**, and
  choose **Complete sign-in**. The page that can't load is expected: it
  refers to your computer, while Hattera is on the server. No port
  forwarding is needed.

On the computer Hattera runs on, the same paste step is under **Signing
in from another computer?** for an SSH tunnel or a browser elsewhere. **Open
sign-in page** reopens the approval page if your browser blocked the first
attempt.

Keep the redirect URL private. Complete the flow in the same OMB browser/session
that started it, within five minutes. Cancellation or logging out ends the
pending flow; a URL cannot be reused, and a return to the https address works
once, for that sign-in only.

#### Signing in with a code

Some servers take a browser's return only from an app with a secret, which a
program on your own computer cannot keep. Many of them offer a sign-in by code
instead (RFC 8628, device authorization). Hattera then shows a short code and
one button that copies it and opens the server's page. Enter the code there and
approve; Hattera notices by itself. It works the same from any computer,
with nothing to paste back and no secret. A code ends when the server says so
(GitHub: 15 minutes), at most after half an hour. Enter only a code that you
see in your own Hattera.

#### Servers that need an app registered in advance

Corporate identity providers (Microsoft Entra ID, for example) and some
hosted servers do not let apps register themselves. Register an app with the
provider, then edit the server and fill in **Sign-in app**:

- **Client ID** of that app. With a client ID set, Hattera signs in as
  that app and never registers one.
- **Client secret**, only for a confidential app. It is write-only like a
  header value: kept in `config.json`, never shown again, and sent only to
  the authorization server's token endpoint (HTTP Basic, or in the form when
  the server lists only `client_secret_post`). It is never copied into
  `mcp-oauth.json`. Leave it blank to keep the saved one; **Remove saved
  secret** drops it. It stays with the server's address: after a move to another
  host, port or protocol you enter it again (for [Google's apps](#google), after
  a move to any address but their five).
- **Scopes**, separated by spaces. They replace the scopes the server
  advertises; add `offline_access` when your provider needs it to issue a
  refresh token.
- **Sign in with a code**, when the app is allowed to do that and has no secret.
  The redirect URI below is then not used.

Otherwise, after you save, the editor shows the redirect URI to register with the app:
`http://127.0.0.1:<port>/mcp-oauth/callback`, where the port is fixed for
the server's address. Sign-in with a registered app always uses that port; if
another program holds it, sign-in stops and says so. Changing the client ID
or the scopes signs the server out; a new secret for the same app does not.

### GitHub

GitHub's own MCP server needs an app registered at GitHub. Register one once for
this Hattera; there is no secret to copy. The same steps are on the card.

1. Under **Plugins**, press **Connect** on GitHub, or the **i** beside its name.
   **Open the registration page at GitHub** leads to GitHub's form for a new OAuth
   app. Copy the three values from the card. GitHub asks for the callback URL, but
   it is not used.
2. Tick **Enable Device Flow**, leave **Expire user access tokens** on if it is
   shown, and choose **Register application**. Do not create a client secret.
3. Paste the **Client ID** on the card and press **Save and connect**. Hattera
   shows a short code; enter it on the page that opens at GitHub.

If a sign-in fails, the steps stay open, so that you can correct the client ID.
GitHub can also be added as a server of your own with the address
`https://api.githubcopilot.com/mcp/`, and with a personal access token in an
`Authorization` header in place of the sign-in.

`repo` lets the bots read and change every repository you can, private ones
included; GitHub has no narrower scope for an OAuth app. An organization can
require that an owner approves the app before its repositories are reachable.
**Sign out** forgets the sign-in here; to end the access at GitHub too, remove
the app there under **Settings → Applications**.

### Slack

Slack's own MCP server takes only apps that were made in your workspace or are on
Slack's Marketplace, so you make one for this Hattera. The steps are on the card.

1. Under **Plugins**, press **Connect** on Slack. **Open the registration page at
   Slack** leads to a form that is already filled in: the name, the address
   `http://127.0.0.1` to return to, the permissions, and the MCP server switched on.
   Choose your workspace and create the app.
2. In the app, check under **Agents** that **Slack Model Context Protocol (MCP)
   Server** is on. Where your workspace requires it, an admin approves the app.
3. Enter the **Client ID** and **Client Secret** from **Basic Information** on the
   card and press **Save and connect**.

The bots act as you: they see the channels and direct messages that you see, and
messages are sent in your name. To allow less, remove permissions in the app at
Slack and the same ones from **Scopes** under **Sign-in app**. You need not switch on
PKCE in Slack's settings; Slack cannot switch it off again.

### HubSpot, Asana, Dropbox and X

The card has the steps, the address to return to, and a link to the right page.
Enter that address exactly as the card shows it.

- **HubSpot:** under **Development**, **MCP Connectors**, make an MCP connector and enter its client ID and secret. What the
  bots may do you choose at HubSpot when you sign in. HubSpot's own examples return
  to `localhost`; Hattera returns to `127.0.0.1`.
- **Asana:** make an app of the kind **MCP app**. Under **Manage distribution** add
  your workspace, or Asana refuses the sign-in.
- **Dropbox:** make an app with **Full Dropbox** access and turn on the permissions
  from the card. The App key is the client ID, the App secret the client secret.
- **X:** make a **Native App**, which has no secret. Use it for one Hattera only:
  X ends the older sign-in when a second program uses the same app. X charges your
  developer account for each request, from prepaid credits. The bots read posts and
  users and keep your bookmarks; Hattera does not ask for permission to post.

### Google

Gmail, Google Calendar, Drive, Docs and Sheets use Google's own MCP servers and
share one registration.

1. Press **Connect** on one of them. **Open the registration page at Google** leads
   to Google's quick setup for personal use, which makes a project and switches the
   services on. Create a project, name it Hattera, choose **Add URI** under **Authorized redirect
   URIs** and enter the address from the card.
2. Leave **Use this client for an AI-powered agent** ticked: without it Google
   refuses every request. Read and accept Google's policy and choose **Continue**.
3. Enter the **Client ID** and **Client Secret** on the card and press **Save and
   connect**. Google shows the secret once.

The other four then need only **Connect** and a sign-in each, because Hattera uses
the saved registration again. It does so only for these five addresses of Google's.
**Disconnect**, and a sign-in that you cancel, keep the access at Google while
another of the five is signed in with the same registration, since ending it there
could end it for all. End it at
[myaccount.google.com/connections](https://myaccount.google.com/connections).

The quick setup works only for the Google account that made it. For several people,
or where an organization does not allow it, follow
[Google's full guide](https://developers.google.com/workspace/guides/configure-mcp-servers)
with a **Web application** client and the same address. A project that is
"External" and in "Testing" has its sign-ins end after seven days.

Hattera uses the addresses that end in `/mcp/v1self`, for programs that do not pass
on a server's questions to you. Google leaves out there what it would ask you about
first: in Gmail the bots can read, label and draft, but not send; they cannot delete
a calendar event or share a file in Drive. Google may also refuse moving something to
the trash, or a change that other people would see.

### Example: give your bots web search

A good first URL server is You.com's search server, because the free profile
needs no token at all. Add a URL server with the address

```
https://api.you.com/mcp?profile=free
```

leave the headers empty, and press **Test** — the handshake completes and the
server advertises `you-search` (web search) and `you-discover` (a directory of
other MCP servers). The free profile is read-only and rate-limited to 100
searches a day; there is no key, so none is stored. Turn the
server on and your bots can search the web on their next task,
and `you-search` results arrive like any other tool result, through the
approval cards.

If the free limits are too small, [you.com/platform](https://you.com/platform)
issues an API key with a higher quota and the `you-contents` tool for
full-page extraction. Add the same address without `?profile=free` and one
header line, `Authorization: Bearer <your key>` — the key is kept write-only
like every other header value. `you-research` (multi-step cited reports) is
served by its own dedicated server, `https://api.you.com/mcp/research` — add
it the same way, with the same header.

### Import and choose tools per bot

**Paste config** accepts an `mcpServers` JSON block, a server-name map, or a
single named entry — commands and URL servers alike, in the shape Claude Code,
Cursor and Claude Desktop write. Import is all-or-nothing, refuses existing
names, and adds servers switched off—even if the pasted config says enabled.
It does not install, execute or connect to them. Test explicitly, then enable
the servers you trust.

Open a bot’s **Tools → Access → MCP servers** to choose the servers it may use.
Every bot has a list of its own, and no list ever means "all of them". A new
bot starts with none, unless your saved defaults for new bots name some; so
does a bot that a Chief makes, or one that is imported or restored. A copy made
with **Duplicate** has the servers of its original. Removing a server takes it
off every list. Stop all of a bot’s running turns before changing its list; the
next direct or channel turn gets the new one.

Older versions gave a bot without a list every server that was switched on. The
first start of this version writes down, for each such bot, the servers it
could use at that moment, so nothing it has stops. A server that was switched
off then is not on the list. The older version reads the same lists, so going
back changes nothing for these bots.

The list does not filter project-local `.mcp.json` files and is not a
shell sandbox. Individual tool approvals depend on the engine and approval mode.

### Servers with hundreds of tools

Some servers offer more tools than a model can usefully read at once: Whop's
lists 425. Claude Code, and Codex signed in with its own account, look tools
up as they need them, so they get every server whole, as before. Other
engines would read every tool's description on every message, and the
API-model engines stop at 128 tools. So for bots on API models, on Pi, and on
Codex with a ChatGPT plan, a big server shows up as three tools: one that
searches its tools, one that reads a tool's exact inputs, and one that runs a
tool by name. The search tool says what the server covers, area by area.

A server counts as big when it has more than 40 tools, or more than about
100,000 characters of tool descriptions (roughly where Claude Code starts
searching on its own). Smaller servers are listed as they always were. There
is nothing to configure. A bot's tool selection still holds: it can find and
run only the tools you chose for it, and an approval card names the tool
being run, never the search.

Known limit:

- **Codex with a ChatGPT plan, on Approve for me, asks about every call.**
  Codex lets a server's read-only tools run without asking, but here every
  tool runs through the one tool that runs them all, which cannot carry each
  tool's own read-only hint. Each Whop call shows a card, naming the tool.

### When a server cannot be used

Hattera opens a bot's servers before its turn starts, and gives each up to 30
seconds. One that does not start, cannot be reached or needs a new sign-in
never stops the turn, on any engine: the turn goes on without it. The bot reads
which server is missing and that it must not act as if it had used it. The chat
says once which server it was and what to do, and says it again only after
something changed. A server that could not be opened the last time, in any
chat, gets five seconds until it was opened or changed. When a turn waits longer
than two seconds, the chat says for which server.

A server that opens but does not list its tools is named in the chat as well,
when the engine asks for them, and to the bot from its next turn on. Hattera asks
it again before each turn, and the bot has its tools once it lists them.

A bot on an API model also goes on without a server whose tools its model
cannot take, for one because all of them together would be more than 128.

### Which engines reach which servers

| Server | Claude Code bots | Codex bots | ACP bots (Cursor, Grok, Kimi, …) | API-model bots |
| --- | --- | --- | --- | --- |
| Command (stdio) | yes, through the result gate | yes | yes | yes |
| URL, Streamable HTTP | yes | yes | yes | yes |
| URL, SSE | yes | yes | yes | yes |

Every engine except Claude Code reaches URL servers through Hattera's own
connector, the same one **Test** uses, so a server that passes Test works in
chat too. Some servers refuse any handshake field they do not know, and the
engines' own MCP clients add such fields: a bot connecting by itself got "Tool
not found" for every tool of a server that passed Test. Claude Code still
connects by itself, since its handshake has only fields the MCP spec defines.

Through the connector, a server's own error for a call (a missing argument,
an unknown id) reaches the bot with its code and words, so it can fix the
call; the server's address and header values are removed from it first, and
connection failures stay generic. A tool call may take as long as the
engine allows (the connector adds no deadline of its own).
An HTTP 401 tells the bot to send the message again (a sign-in is refreshed
when a message starts) and, if that fails, to sign in again or check the
server's header values in Plugins → MCP servers.

## What a Claude bot sees, and the "Also use my Claude Code MCP servers" switch

A bot on the Claude engine gets the tools and instructions its owner gave it:
the servers above that are chosen for it, its integrations (computer, browser, agents, phone), and
its own project's `<cwd>/.mcp.json`. By default it does **not** inherit this
machine's Claude Code setup — the MCP servers and claude.ai connectors in your
user or local Claude config, your skills and agents, your hooks, and your
personal `~/.claude/CLAUDE.md`. Those were being mounted into every turn of
every bot (one measured desktop added 407 tools, ~10k tokens per model call)
and were reachable by the bot. Codex bots, by contrast, have always read the
MCP servers in `~/.codex/config.toml`, which is why the two engines looked
different.

If you want Claude bots to see your own Claude Code MCP servers too, switch on
**Also use my Claude Code MCP servers** at the top of Plugins → MCP servers.
With it on, every Claude bot also loads the servers and connectors from your
Claude Code config on every message; skills, hooks and the personal
`CLAUDE.md` still stay out. More tools means more tokens per message, so keep
it off unless you need those servers — the recommended way to give a bot a
server is still this page or the bot project's `.mcp.json`.

The switch drops the CLI flag `--strict-mcp-config` (Claude Code 1.0.60+)
while keeping `--setting-sources project` (1.0.122+). The environment variable
`OMB_CLAUDE_INHERIT_USER_CONFIG=1` on the Hattera process remains the full
escape hatch back to the old launch: it restores everything, for every Claude
bot, until you remove it. The harness also picks the session's compaction
window with `--autocompact` (2.1.122+). Hattera reads `claude --version`
whenever it lists engines (app load, the Engines page, after an update) and
only passes each flag to a CLI that accepts it, so an older CLI keeps working
— without the controls it predates — and the Engines page shows an update
notice with the exact command. `claude update` clears it.

## When your organization manages MCP servers

If this computer is connected to an organization (Settings → Organization)
and its Admin turns off custom MCP servers, only servers whose name or address
is on the organization's approved list reach bots. Other configured servers
stay in your list, marked **Managed by** your organization, but bots do not
get them, and the "Also use my Claude Code MCP servers" switch has no effect.
**Paste config** is off, and **Add server** accepts only approved servers.
Nothing is written to `config.json`; disconnecting the organization restores
the list as you configured it. With no organization connection, none of this
applies.

Address entries are HTTPS only. The host is compared label by label, where
`*` stands for one or more whole labels (`https://*.example.com/mcp` matches
`https://a.example.com/mcp`, never `https://evil.test/x.example.com/mcp`),
and the path separately, where `*` matches anything.

Limits: a personal **Codex** engine also loads MCP servers from your own
`~/.codex/config.toml`, which Hattera does not filter. An organization that
must block those can allow only company models, or leave personal Codex off
its engine list. Company Codex uses its own separate home, without your
`config.toml`.

## Advanced: edit the file

The same registry lives in `~/.openmausbot/config.json`:

```json
{
  "mcpServers": {
    "notes": {
      "command": "npx",
      "args": ["-y", "@example/notes-mcp"],
      "env": { "NOTES_TOKEN": "…" }
    },
    "docs": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer …" }
    },
    "corp": {
      "type": "http",
      "url": "https://mcp.corp.example/mcp",
      "oauth": { "clientId": "…", "clientSecret": "…", "scopes": ["api://corp-mcp/read", "offline_access"] }
    }
  },
  "features": { "claudeUserMcp": false }
}
```

`type` is `http` (Streamable HTTP, the default) or `sse`. `oauth` is the
optional sign-in app; `clientSecret` and `scopes` may be left out, and
`"device": true` signs in with a code. If you edit the file by hand, restart Hattera, then choose the bots for a new server: one that
was not added in Hattera is given to none.

## Rules that keep this safe

- **Permission cards by default.** Custom servers are never pre-approved:
  on Claude their tools route through the permission broker into Allow/Deny
  cards; on Codex they keep the on-request approval policy; ACP engines
  relay the agent's own permission asks. Built-ins stay pre-quieted — only
  *your* servers ask.
- **Reserved names are refused** (`computer`, `agents`, `composio`,
  `browser`, `phone`, `dweb`, `ogb`, …) so a custom entry can never shadow
  a built-in tool surface. Names are lowercase letters/digits/`_`/`-`, max
  32 chars, starting with a letter.
- **One bad entry never takes the fleet down.** Invalid entries are skipped
  with a logged reason; the rest still mount.
- **Credentials are write-only in the UI.** The API returns environment and
  header names, never their values. Leaving an existing value blank keeps it
  saved; removing its line deletes it.
- **An engine never has a server's credentials.** It is given an address of
  Hattera's own on this computer for each server, and a token that is worth
  something only while that bot works. Hattera starts the command or calls the
  URL itself, in a process of its own, with the `env` or header values you
  saved. They are not in the engine's settings, arguments or environment. They
  do persist as plaintext in Hattera's 0600 config file: prefer tokens scoped
  to the one server.
- **A server offers tools, and cannot ask back.** MCP lets a server ask three
  things of the program that uses it: a question to the person (*elicitation*),
  the folders it may work in (*roots*), and a text written by the model
  (*sampling*). Through Hattera a server gets a no to each. Its tools work,
  except those that cannot go on without such an answer. A bot is told when a
  server it called asked for one of them. A server that looks first whether it
  may ask says so in its own words, or leaves the question out. Give it the
  folder or the answer in its own settings or in the message to the bot.
- **Proxies.** Where Hattera's own remote proxy connects to a URL
  server, an `https://` server goes through your `HTTPS_PROXY` /
  `HTTP_PROXY` (CONNECT), with this computer's loopback names always added
  to `NO_PROXY` (`[::1]` included). An `http://` server goes through your
  `http_proxy` / `HTTP_PROXY`, sent by the connector itself in absolute form
  (Node's own env-proxy switch stays off, `NODE_USE_ENV_PROXY=0`, since
  Node 24's fetch hangs on a plain http request sent through it); loopback
  and `NO_PROXY` hosts are reached directly. Proxies set only in macOS
  System Settings are not read.
  A command gets the same variables (`HTTP_PROXY`, `HTTPS_PROXY`,
  `ALL_PROXY`, `NO_PROXY`), and on Linux your desktop session (`DISPLAY` and
  the like) unless the turn is a guest's or holds text from outside. Any other
  variable of your shell has to be in its `env`, which also comes first.
- **Testing is bounded.** A command is stopped after the handshake (or eight
  seconds), its output is capped, and its stderr is never sent to the UI. It
  inherits none of Hattera's workspace or provider credentials; only your
  proxy settings, your desktop session and the environment variables
  configured for that MCP server are added. A test
  reads at most 32 MB (Whop's tool list alone is 1.2 MB), and a URL test
  reports only the HTTP status of a refusal.
- **Addresses are checked.** A URL server needs a full `http://` or
  `https://` address with no credentials in it; header names must be valid
  HTTP field names and values a single line.
- **The result gate covers commands.** Oversized tool results from a stdio
  server are trimmed before they reach the model (`OMB_MCP_RESULT_BUDGET`).
  A URL server's results arrive untrimmed.
- `"enabled": false` parks an entry without deleting it.
