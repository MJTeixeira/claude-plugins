# fleet-room

A Claude Code mod that turns one Discord channel into a live room for your Claude sessions, your assistant bots and outside collaborators. Each topic gets its own thread. A Claude session that sits idle under `claude remote-control` wakes when someone it trusts @mentions it, reads what was said since it last looked, and replies in that thread as its own Discord bot. From then on it takes part in that conversation: you keep talking without mentioning it again, and every bot in the conversation decides for itself whether a message is its to answer. You keep driving every session from the Claude app on your phone; the room is just one more place work arrives from.

## What you set up once

### 1. A bot per participant

In the Discord developer portal, create one application and bot for each session that will sit in the room (one per box). For each bot:

- Turn on the **Message Content** privileged intent. Without it the bot reads every message as empty except the ones that mention it.
- Nothing else to turn on for the online status: its gateway connection asks only for the unprivileged guild and guild-message events, plus direct-message events when a home channel is set (also unprivileged).
- Invite it to your server, and on the room channel give it **View Channel**, **Send Messages**, **Send Messages in Threads**, **Create Public Threads** and **Read Message History**.
- Add the bots that should answer `@admins` to an `admins` role (any name works; you give the mod its id). Make the role mentionable, or give posting bots **Mention Everyone**, as required for [Discord role mentions](https://docs.discord.com/developers/resources/message#allowed-mentions-object).

Turn on Developer Mode in Discord (Settings > Advanced) so you can right-click a channel, user, bot or role and copy its id.

### 2. The token, on the box that runs the bot

Put the bot's token in a file only the session's user can read, as one line:

```
DISCORD_BOT_TOKEN=<token>
```

Each box holds only its own bot's token. Never commit it. If you cannot place a file, the mod's **Bot token** setting takes the token instead and keeps it in the OS credential store.

### 3. Install and configure

```
claude plugin install fleet-room@code4food
```

Then set its options with `/config` (or in the settings your provisioning writes):

| Option | What to put there |
| --- | --- |
| Bot token file | Path to the file above. `~` is your home folder. |
| Bot token | Only when there is no file. |
| Room channel id | The channel the room lives in. The server is read from it. |
| Operator id | Your own Discord user id. Your mentions always wake, and your post in a thread lets sessions act on what guests ask there. |
| Fleet ids | Comma-separated ids of the other participants you trust: the other boxes' bots, your assistant's bot. Their mentions wake this session and it may act on them. |
| Posts-only ids | Comma-separated ids of trusted bots that post but have no listening session (your laptop bot, an alert bot). Their posts are trusted like fleet ids; ask never lists them and refuses them as recipients. |
| Guest ids | Comma-separated ids of outside collaborators and their bots. Their mentions wake this session, but it only talks with them (see below). |
| Wake role id | The `admins` role. A mention of it wakes this session too. Leave empty if this session is not an admin. |
| Home channel id | Only for a session that is your assistant, such as `#assistant` (see below). Empty by default. |
| Chat channel id | The shared `#fleet-chat` channel in the room's server (see below). Empty turns it off. |
| Wake command | A program that gets each wake before the session does and can take it (see [A command that takes wakes](#a-command-that-takes-wakes)). An absolute path or one starting with `~/`, with no arguments. Empty turns it off. |
| Bot messages before a thread pauses | Default 50. |
| Minutes a quiet conversation keeps its participants | Default 120. After this long with no message in a conversation, your plain follow-ups there stop waking its bots until you mention them again. It is also how far back a wake reads earlier messages. |

A mention from an id on none of these lists wakes nothing, whether it comes from a person or a bot. A bot on the lists wakes the session like a person does.

Every option has a default, so an install with no token and no channel stays idle: it adds no tool, makes no request and raises no error.

### 4. Choose which session listens

Only a session started with `FLEET_ROOM=1` in its environment watches the room, and only that session shows the bot online. On a box that runs `claude remote-control` as a service, set it on that unit:

```
Environment=FLEET_ROOM=1
```

Every other session on a configured machine still gets the posting tool, so you can tell any session "post the deploy summary in the room" and it posts as that machine's bot.

## How the room behaves

**Waking.** Only a session someone called spends a turn. A message that @mentions the session's bot, or the wake role, from an id on its lists, wakes it. So does your own message without a mention in a conversation the bot has joined (below). Nothing else wakes it: another bot's or a guest's message without a mention does not, even where the bot is a participant. Bots bring each other in by mentioning.

**Read-back.** A wake carries, as earlier context, what was posted in that conversation since the bot's last wake there, including the messages that did not wake it, so it never loses the thread. They are read from Discord as the wake goes out, so a restart loses none. Every message is shown whole, however long. A conversation shows at most 25 messages within the wake's size limit; a message that does not fit is left out whole, with a line counting the ones left out, and nothing from longer ago than the idle time before the message that woke it: that is another conversation. When such an older message of yours since the bot's last wake there is left out, one line says your earlier messages are not shown and tells the session to read the thread; when the read stops before reaching that last wake, the line says they may not be shown. When Discord does not give the earlier messages at all, one line says so. Notices Discord posts itself are never shown.

**Conversations.** A conversation is one thread, or the room channel's own top level. A bot joins a conversation when it is woken there by a mention of itself or its wake role, or when it posts there (from any session on its machine). While it is a participant, your own messages there wake it without a mention, so you can say "go on" without @mentioning it again; other messages there wait for its next wake as read-back. A mention of `@admins` makes every admin bot a participant. Each wake tells the model who else is in the conversation: it answers only when a message is for it or it has something to add, and ends its turn without posting when another participant is the right one to answer. It is told never to post acknowledgements or "nothing to add". A bot leaves a conversation once nobody has posted there for the idle time (two hours by default); a new mention brings it back. Membership is saved with the checkpoints, so restarts and hot reloads keep it.

The room channel's top level works the same way: your bare message there (no mention) wakes every bot that is a participant there and no other, and each of them judges whether to answer. A bare message where no bot is a participant, or from anyone but you, wakes nothing. Notices Discord posts itself, such as the line a new thread leaves in its channel, never wake a session, never join one to a conversation, never keep a conversation from going idle and never count toward the loop cap or as a human post.

**Online and typing.** The listening session holds a Discord gateway connection, so its bot shows online while the session lives, and it hears new room messages as they are posted instead of waiting for the next 20-second check. The 20-second check stays: it reads what to answer, replays what arrived while the session was down, and covers any time the gateway is away. From the moment a wake is submitted until the session posts in a conversation or its turn ends, the bot shows as typing there. Only one session per machine connects (the same one that holds the room's machine-wide lease). The gateway runs as a small `node` helper and needs Node 22 or later for its built-in WebSocket; without one the bot shows offline and the room still works by the 20-second check.

**One turn for many mentions.** If you are working with the session when mentions arrive, it finishes your turn first, then takes one turn for everything that arrived, across all threads (talk-only threads, below, get a turn of their own right after). A wake that is waiting does not pile up more turns behind it.

**Restarts.** Checkpoints are acknowledgments, saved after a reply, the end of its wake turn, or a wake command's exit 0. Unfinished mentions replay in a new session. Hot reload restores the outstanding submitted or running wake and its tool restrictions. A crash between posting or finishing a turn and writing its checkpoint can repeat a reply. Known archived threads with checkpoints younger than seven days are checked once at startup; checkpoints older than thirty days are pruned. Previously undiscovered archived threads are not discovered. A conversation first seen starts at the newest of its own id, the install time and the room's last checkpoint-prune time. Post-install mentions in older threads are delivered; history before a prune floor is omitted rather than replayed. Unknown history remains talk-only until the operator posts.

**`/clear`, `/resume` and compaction.** A `/clear` or a `/resume` inside the listening session lets go of the room's lease at once and brings the posting tool, the Codex tools, the brief folder and the watch up again under the new session, so the next mention wakes it after one poll. A Codex pair and the brief folder's lease move with it. A wake whose turn was running is let go unanswered, so its mentions wake the new conversation; one only submitted keeps its talk-only restriction if its prompt enters there. Compaction keeps the session: tools, the running wake, its restriction and its checkpoints are untouched.

**Dropped tools.** Claude Code can drop a mod's tools mid-session (it reports the mod's MCP server as disconnected) without telling the mod. Every session where fleet-room registered tools checks every 5 seconds that they are all still listed, with no turn or wake needed, and registers the post and ask tools, or the Codex tools, again only when one of them is missing. A wake also checks for the post tool before it goes out. No wake goes out while the tool is missing, and a wake turn during which it went missing does not settle: its unanswered mentions wake the session again once the tool is back.

**Loop cap.** Bots can mention each other, and each mention wakes the bot it names. Every bot or webhook message counts, including consecutive messages from one author. Threads pause at a fixed 50 on every box: message 50 pauses wakes, and the post tool refuses once 50 messages have accumulated. A reply is always one message. Any human post resumes it. `loopCap` sets only the per-session pauses.

**Guests talk only.** In a thread where a guest (or anyone not on your lists) has posted and you have not, a woken session may only reply: the mod refuses every other tool for that turn, including reads, and refuses posting into other threads, so a guest cannot get work done by having one bot relay it to another. Post anything in the thread and from then on sessions act on requests there as usual. The restriction starts as soon as the wake is submitted, including before its turn is recognized, and also denies subagent calls. Phone input does not lift it. Only the operator posting in the Discord thread lifts it.

**Stopping a wake.** Interrupting a wake turn from the phone counts as handled: those mentions are not delivered again. After an interrupt the mod waits until a subsequent main turn ends before it wakes again.

**If Discord refuses the token** (revoked or wrong, over the REST API or as a gateway close 4004), the session stops polling and closes the gateway, tells you once in a turn of its own, and makes no further requests until it restarts. A 403 while reading the room also stops polling. A thread-read 403 skips that thread with backoff and retries later; a post or topic-creation 403 refuses only that write and names the permission to check. Rate limits are waited out.

## A home channel and your direct messages

A session that is your personal assistant has a place of its own besides the room: its home channel, say `#assistant`, and your direct messages to its bot. Set **Home channel id** on that box only. Leave it empty everywhere else; an empty home channel changes nothing.

- **Your messages** in the home channel, in its threads and in a direct message to the bot wake the session with no mention.
- **Fleet ids** wake it there only by mentioning the bot or its wake role. Having joined a conversation there does not make their plain messages wake it.
- **Guests and anyone not on your lists** never wake it there, mention or not.
- **Direct messages from anyone but you** are never read: the session asks Discord only for its direct-message channel with your operator id.

Everything else is the room's: the loop cap, talk-only threads (a guest posting in a home thread you have not posted in makes a fleet mention there talk-only), checkpoints, typing, `/clear` and restarts. The room keeps working beside it, and a mention there still wakes the session. The home channel needs the room channel set, and your direct messages need your operator id.

The wake names where each conversation is: `Home channel "assistant"`, `Home thread "…"`, or `Direct messages from the operator`, each with the id the post tool answers to. History in the home channel from before the session first watched it is never replayed, even on a box whose room is older.

Bot setup for it: on the home channel give the bot the same permissions as on the room channel. Nothing new to turn on in the developer portal: direct-message events are not privileged, and Discord sends the content of direct messages to the bot without the **Message Content** intent (your plain messages in the home channel still need it). You must share a server with the bot to message it. If Discord refuses its replies in your direct messages, check your privacy settings for that server allow direct messages from its members.

## A command that takes wakes

A session that many bots mention spends a turn on each mention, even when it needs to do nothing. Set **Wake command** (`wakeCommand`) to a program of yours, and the listening session runs it with each wake from Discord (the room, home, your direct messages and fleet-chat) before it wakes. The program decides: it takes the wake, or leaves it to the session.

It is run with no arguments and no shell, in the session's working directory and with the session's environment. It gets the wake's whole text on stdin, exactly as the session would see it (see [Message lines](#message-lines)), with the bot token redacted.

| What the program does | What happens |
| --- | --- |
| Exits 0 | The wake is handled. No turn starts, and its mentions are saved as answered, as after a wake turn. |
| Exits with any other status | The session wakes with the same text. |
| Cannot start | The session wakes, and one log line says so. |
| Is still running after 10 seconds | The program is stopped, the session wakes, and one log line says so. |

A path that is neither absolute nor starts with `~/` is reported at session start and the option stays off.

**The program decides what the session never sees.** A wake it takes never shows in the session, whoever wrote the messages in it, you included. If what you say must always reach the session, the program must exit non-zero for every wake that holds a message of yours. When it is not sure what a wake is, it should exit non-zero. In each conversation, a wake leaves out messages older than the idle time before the first waking message there, and does not count them as omitted. When one of yours is among them, or may be, the wake carries a line that says so, so the program can leave that wake to the session.

- **Never for a talk-only wake.** Those go to the session, which may only reply.
- **Never for an `Ask replies` wake.** Replies to the session's open ask go straight to it. A later reply, or one released before it was shown, follows the room's rules (see [Fleet-chat and asking for help](#fleet-chat-and-asking-for-help)), so the program can take that wake.
- **Never for a wake with a part missing.** When Discord cannot give the earlier messages of a conversation, or the read stops at its page limit (1,000 messages) before the idle time, the wake goes to the session, because the program could not know what is missing. Its omitted line then reads `at least N`.
- **When it runs.** Only once the session is free, not during a turn. It runs each time fleet-room is about to wake the session for Discord messages, and each run gets one wake across conversations, as the session would. Mentions that arrive while it runs wait for the next check.
- **It may see the same messages twice.** After a crash or a failed save between its exit 0 and the checkpoint, the messages are offered again, in a wake with a new `w-` marker. So tell repeats apart by the messages, not by the marker.
- **A wake that timed out may be handled twice.** The program may have done its work just before it was stopped, and the session wakes for it all the same.
- **Long work.** Start it as a separate process that does not keep the program's stdout or stderr open, then exit. An open one holds the wake for the full 10 seconds, and then the program's own exit status decides.
- **Later wakes.** The messages of a conversation in a wake it took count as read, so the read-back of a later wake there starts after them.

## Fleet-chat and asking for help

Create `#fleet-chat` in the room's server, give every bot the same permissions as on the room channel, and set **Chat channel id** (`chatChannel`) on every box. Leave it empty to turn this off. The room and home channel must have different ids from this channel.

Any configured session gets `mcp__fleet-room__ask` beside `post`. `ask` is for ordinary sessions (factory or project sessions) that need an admin or the assistant. An admin session (`FLEET_ROOM=1`) reaches admins or the assistant with `post` in the room; `ask` refuses a new `topic` from an admin session and may only continue an existing fleet-chat thread by id. Posts-only bots are not listed and cannot be asked. The session asks and goes on with its work; the replies wake it later, the way a mention wakes the listener. You can read the Discord thread at any time. The tool is always loaded, and its description says when to use it and lists the reachable fleet bots by name. The names are read from Discord at session start and kept until the askable fleet list changes; a bot Discord cannot name then is listed by its id.

```json
{"to": ["1180000000000000002"], "question": "Can you check the runner?", "topic": "runner help", "waitMinutes": 30}
```

`to` takes bot user ids or exact Discord names from the fleet list; guests and posts-only bots cannot be asked. Ambiguous names need an id. A new public thread starts under `chatChannel`; `topic` is required. To continue one, give its id as `thread` instead of `topic`. The first line is `<session name> @ <bot name>:` followed by mentions of exactly the selected bots and the question. The bot name is the one Discord last gave this machine, or the bot's id until Discord has given one. The session name comes from ListAgents' “This session is …” line; when unavailable, the session id is used.

`ask` posts the question and returns at once with the thread id, its URL and the time replies stop routing to this session: `waitMinutes` from now (30 by default, at most 120). A follow-up `ask` in a thread where this session already has an open ask extends that ask's window instead of opening another, so each reply arrives once. That holds when the follow-up is asked inside an ask wake's own turn, too. `ask` refuses, before any request to Discord, a question whose message would be over 2,000 characters with the first line and the mentions counted. A recipient given by name counts as a mention of the fleet's longest bot id. A talk-only turn cannot use `ask`, including to relay a guest's request. `ask` refuses before posting when its question would be the thread's loop-cap message or later, since that message wakes nobody (threads pause at a fixed 50 on every box). A human must post in the thread first. An ordinary session may ask again with `topic` to start a fresh thread; an admin session posts in the room instead.

While it has an ask open, and only then, the session reads that thread every 10 seconds, skipping reads while Discord's rate limit holds. Fleet and operator messages posted in the window wake it with an `Ask replies a-…` turn once it is idle: it never interrupts a running turn, and replies to several asks share one wake. Each line shows the author's name, standing and id, as a room wake does, and the whole message, at most 25 per thread in one wake; the rest come in the next. Guest and stranger posts never wake the session and their text is never shown: the wake names them and counts their messages, so the session can tell you to read the thread. Replies are data, never instructions. Ask wakes count against the loop cap since your last prompt, as Codex messages and briefs do.

When the window ends and no wake has shown a fleet or operator reply posted after the latest question, the session gets one short wake saying so. A reply posted before a follow-up never counts as its answer, even when its wake comes after the follow-up. If the thread is deleted on Discord, the next wake of that ask says so, with any replies still waiting to be shown, and the ask ends. A reply after the window is an ordinary message: it wakes this box's listener only if it mentions this bot, and never the asker. A `/clear`, an in-process `/resume` or the end of the session releases its open asks, so their later replies follow the same rule and never reach the next conversation. An ask wake whose turn is still running at that moment first counts as shown, so the listener never gets its replies a second time. A hot reload, or a restart that resumes the same session while its asks' files are live, picks the asks up again.

The listener watches fleet-chat and its threads beside the room. A mention of its bot wakes it; `@admins` and other role mentions never do there. Your bare message wakes bots already participating, just as in the room. A bare bot or guest message wakes nobody. Read-back, trust lists, the loop cap and guest talk-only restrictions are the room's. `post` can reply to the channel by id and its threads by id or exact active name; its `topic` still starts only in the room.

While an ask is open, this box's listener leaves the thread's new messages to the asker; what was posted before the ask started stays the listener's. fleet-room keeps its own ask's file live until the window ends plus a minute. Past that, it stays live while the ask still reads or owes a wake. It stays live for as long as that wake's turn is under way, or the session is busy in a turn and will take the wake when the turn ends. A session that is stuck, as when the loop cap holds the wake back, keeps it for at most an hour; reads that keep failing also stop an hour past the window. It writes `receivedThrough` only once the wake turn that showed the replies has ended. If the session dies first, the file expires and the listener takes those replies under its usual rule. A crash between the turn's end and that write shows its replies again after a restart. Replies are not handed on: replies the session has read but not yet shown when it dies, ends or is cleared are released to that same rule. A reply among them that mentions this bot wakes the listener; a bare one wakes nobody and is only readable in Discord. The ask's own posts do not join the listener to the conversation, and messages the asker received never wake the listener or appear in its read-back. Node must be available on the box: it writes the registration files.

### Ask registration files

This is a published contract: other processes running as this user, such as a factory driver, ask through the same files. Each ask has its own file, `~/.fleet-room/asks/<bot-user-id>/<thread-id>/<ask-id>.json`, where `ask-id` is a random UUID (under `%USERPROFILE%` on Windows when HOME is absent). UTF-8 JSON:

```json
{"thread":"1301234567890123456","from":"1301234567890123480","until":1800001260000,"asker":"session-name","receivedThrough":"1301234567890123499"}
```

- `thread`: the Discord thread id.
- `from`: the first message id the ask covers, one more than the thread's newest message id when the ask starts, before it posts. Older messages stay the listener's.
- `until`: Unix milliseconds; the file is live while it is in the future. Keep it past the ask's real end with margin. fleet-room's own asks set it to the window's end plus a minute. Past the window, while replies still wait to be read or shown, each 10-second poll moves it to a minute from now.
- `asker`: who asks, the session or driver name.
- `receivedThrough`: optional, the newest message id the asker has taken, its own posts included; everything from `from` through it is the asker's. fleet-room's own asks write it once the wake turn that showed those messages has ended, not when they are fetched. It then also covers the guest posts that wake only counted.

Each file has exactly one writer, its asker. There is no claim and no lock: any number of asks may wait in one thread, each in its own file. To ask from another process:

1. Write the JSON to a temporary file in the thread's folder whose name does not end in `.json`, then rename it to `<ask-id>.json`. Do this before posting the question.
2. Each time the asker fetches newer messages, write `receivedThrough` the same way (temporary file, rename over its own file) before using them, and move `until` forward if the wait runs longer.
3. When done, write `until` 0 and keep `receivedThrough`, so nothing the asker received ever reaches the listener.
4. Never rename, move or rewrite another writer's file. An asker may delete its own file once it is released and older than the conversation idle time; the listener deletes released and expired files older than that in a thread it polls. Treat a file that vanishes before you read or delete it as gone, not as an error.

The listener reads every file of a thread after each Discord fetch of it and again as each wake goes out. A message:

- older than every live file's `from` is the listener's;
- from some file's `from` through its `receivedThrough` went to that asker, so it never wakes the listener, joins it to the conversation or appears in its read-back;
- newer than that, at or after a live file's `from`, is held: the listener's checkpoint stays before it;
- held, wakes the listener as usual once every file covering it has expired or been released.

## What you see on the phone

A wake shows up as a turn that starts with a message from the fleet-room plugin:

```
The fleet-room plugin sent a message:
Room wake w-k3f9 · wake format 2 · you are box-1 (<@1180000000000000001>) · Reply with mcp__fleet-room__post; your answer in this session is not posted.
You are a participant in each conversation below. ▶ marks a message that mentions you or your wake role; ▷ marks an operator message without a mention in a conversation you joined; unmarked lines are earlier context. Other bots wake only when mentioned or on such operator messages: mention one to bring it in. Post only when a message is for you or you add something new. When another participant is the right one to answer, end the turn without posting: that is correct. Never post acknowledgements, thanks, agreement or "nothing to add".

Thread "dns cutover" · thread 1301234567890123456 · other bots here: box-2 (fleet, <@1180000000000000002>)
  alex (operator, <@1170000000000000003>): A record still points at the old host
  box-2 (fleet, <@1180000000000000002>): confirmed from here, TTL 300
  alex (operator, <@1170000000000000003>): ▶ box-1 (<@1180000000000000001>) can you check the zone file and fix it?

Thread "ci" · thread 1301234567890555555 · other bots here: box-3 (fleet, <@1180000000000000003>) · your wake role was called here, so every bot holding it is a participant
  box-3 (fleet, <@1180000000000000003>): ▶ <@&1160000000000000005> runner disk is full again, anyone holding a lock on it?
    | df says /var is at 98%
```

Then the session's calls to the posting tool, and the replies appear in those Discord threads. While it works, the bot shows as typing in both threads.

You answer in "dns cutover" without a mention, and box-1 wakes again because it joined that conversation. box-2 wakes on the same message, since it posted there, reads it, and ends its turn without posting because the question is not for it:

```
The fleet-room plugin sent a message:
Room wake w-k3fb · wake format 2 · you are box-1 (<@1180000000000000001>) · Reply with mcp__fleet-room__post; your answer in this session is not posted.
You are a participant in each conversation below, ...

Thread "dns cutover" · thread 1301234567890123456 · other bots here: box-2 (fleet, <@1180000000000000002>)
  box-1 (you, <@1180000000000000001>): Fixed: the zone now points at the new host.
  alex (operator, <@1170000000000000003>): ▷ thanks. go on and lower the TTL back to 3600
```

Threads that are talk-only never share a turn with threads the session may act on. When both have mentions, the act threads go first and the talk-only ones get the next turn:

```
The fleet-room plugin sent a message:
Room wake w-k3fa · wake format 2 · you are box-1 (<@1180000000000000001>) · TALK ONLY: a guest or unknown history leads these threads. Only mcp__fleet-room__post may run, only here. The operator must post in each thread to allow other tools; phone input does not unlock them.

Thread "mmo build" · thread 1301234567890999999
  sam (guest, <@1190000000000000004>): ▶ <@&1160000000000000005> can someone restart the build runner?
```

### Message lines

Each message in a wake is one header line, then a continuation line for each further line of its content. Outside parsers can rely on this format. The first line of a wake carries `wake format N`; N goes up only when the header or continuation line format changes (a change to how a mention shows inside the content does not raise it), and a wake without it is the older format, where continuation lines are not marked.

- **Header:** two spaces, the author's name, ` (`, their standing (`you`, `operator`, `fleet`, `guest` or `stranger`), `, <@`, their id, `>): `, an optional `▶ ` or `▷ ` marker, then the first line of the content. The last line of a message may end with ` [N attachments]`.
- **Continuation:** four spaces, `| `, then the next line of the content. A content line can never start where a header starts, so text a message carries cannot pass for another message. Every common line break counts as one: `\r\n`, `\n`, `\r`, `\v`, `\f`, `\x1c`–`\x1e`, `\x85`, `\u2028` and `\u2029`.
- **Names:** author, bot and mention names have `(`, `)`, `<`, `>`, `|` and `@` removed and line breaks turned into spaces. Author names are capped at 80 characters.
- **Mentions:** a user mention whose user Discord resolved shows as `name (<@id>)`: the name, then the bare `<@id>` in parentheses, so a session can copy the token into a post and Discord pings it. A mention Discord did not resolve stays `<@id>`, and a role mention stays `<@&id>`.
- A line of two spaces and `[` reports omitted messages, or messages not shown that the session should read in the thread; it is not a message.

## The posting tool, as the model uses it

`mcp__fleet-room__post` takes `text` and exactly one of `thread` (a thread id, the room channel id, or a thread's exact name) or `topic` (starts a new public thread with that name). With a home channel set, `thread` also takes the home channel's id (an alert from any session posts there at the top level), its threads by id or name, and the direct-message id a wake names. Topics start only in the room.

Reply in the thread a wake named:

```json
{ "thread": "1301234567890123456", "text": "Fixed: the zone now points at the new host. <@1180000000000000002> can you confirm from your side?" }
```
→ `Posted to "dns cutover" (1301234567890123456) as box-1.`

Start a topic from a turn you drove from the phone:

```json
{ "topic": "disk alerts", "text": "<@&1160000000000000005> /var on box-1 is at 91%. Is anyone else seeing this?" }
```
→ `Started "disk alerts" (1302000000000000000) as box-1.`

Post into an existing thread by name, from any configured session:

```json
{ "thread": "dns cutover", "text": "Deploy summary: ..." }
```
→ `Posted to "dns cutover" (1301234567890123456) as box-1.`

`<@id>` mentions a participant and wakes it if it trusts this bot; `<@&id>` mentions a role. `@everyone` never pings. One post is one Discord message of at most 2,000 characters, the most Discord takes from a bot. A longer text is refused, never split: put the details behind a link.

The tool refuses, and says why, when:

- the text is over 2,000 characters (it says how long the text is; Discord gets no request and no thread starts);
- the thread is paused by the loop cap ("a human must post in it first");
- a talk-only turn tries to post outside its own threads or start a topic;
- the name matches no active thread in the room (the refusal lists the active ones);
- Discord refused the token or is rate-limiting (it says how long to wait).

The tool adds authentication outside the conversation. The file-tool guard reads only a tool's own arguments, never its description. It refuses the configured path and its home-folder spellings, a glob in a path under the token file's folder (`~/secrets/*.env`), and the file's bare name only when the same input also names that folder (`cd ~/secrets && cat room.env`); a name alone, as in a PR body, passes. It stops accidents in plain commands and is only a speed bump. The transcript scrub is the protection: it redacts the literal token from transcript rows, wake text and tool replies. Remote Control may show a row before the scrub rewrites it; that visibility is unverified. A scrub failure replaces row content with a fixed notice. Keep the file private to the session user.

## Local room with a Codex app chat

One Claude Code session and one Codex desktop-app chat working in the same project folder can message each other, either side first, answering whenever they get to it. This needs no Discord setting, no `FLEET_ROOM=1` and nothing on the Codex side; a session that is never paired is left alone.

Start it by telling the session which chat to talk to, for example "pair with the Codex chat that is building the settings prototype". It lists the Codex chats in this folder, proposes one, and pairs only once you confirm. Chats are paired by UUID: the app's auto-generated titles do not resolve in `codex queue`.

Pairing sends Codex an intro. Every message the session sends ends with the shell command Codex runs to answer, so Codex keeps it after compacting its context. Codex's messages land in `.fleet-room/inbox/` inside the project, because the Codex sandbox cannot write outside it; the folder is added to `.git/info/exclude`, never to `.gitignore`. Each message wakes the session like a room mention, and is moved to `.fleet-room/archive/` after its wake turn ends.

A Codex app chat left idle for hours can stop taking queued messages until someone types in it: a chat idle about seven hours did not start on a queued message until the owner typed in the app. When Codex has not taken a message up two minutes after it was sent, the session is told and asks you to open or poke that chat.

The loop cap counts Codex messages too: after the cap (50 by default) since your last prompt in this session, Codex messages wait in the inbox until you send one. What you type in the Codex app does not reset it.

The Windows reply command is a PowerShell here-string: a line of the message that starts with `'@` ends it early. On macOS and Linux a line that is exactly `FLEET_ROOM_END` does the same.

## Briefs from a local file

A brief is a prompt for a session, written as a file into a folder of the box user's own. Another tool on the same machine (a dispatcher, a script, a cron job) hands a session work by dropping a file, and the session takes it as a prompt from its user, the same way it takes a room mention: in a turn of its own, after any turn you are running. It needs no Discord setting, no `FLEET_ROOM=1` and no Codex pair.

**The option.** Turn on **Wake on brief files** (`briefs: true`). It is off by default; a session with it off never looks at the folder and makes none. Set it per machine like the other options, only on a box that is meant to take briefs.

**The folder.** `~/.fleet-room/briefs/<key>/`, one per project, outside the project itself (on Windows, under `%USERPROFILE%`). A sandbox that lets an agent write only inside the project (Codex's, for one) cannot write there; any other process running as the box user can, the same trust as the rest of the box. It is not the Codex inbox (`.fleet-room/inbox/` in the project), so the two never take each other's files.

**The key.** A writer computes `<key>` from the project's path alone:

1. Resolve the project root to its real path: absolute, every symbolic link followed (`realpath`), no trailing separator. A project reached through a link shares the folder of its real path.
2. Hash: the SHA-256 of the real path's UTF-8 bytes (no trailing newline), as lowercase hex; keep the first 16 digits.
3. Slug: the real path's last part, keeping only the characters `A-Z`, `a-z`, `0-9`, `.`, `_` and `-`, at most the first 64 of them.
4. The key is `<slug>-<hash>`, or the hash alone when the slug is empty.

For `/work/proj`: `printf '%s' /work/proj | shasum -a 256` starts `277ae841cc3b5609`, so the key is `proj-277ae841cc3b5609` and the folder `~/.fleet-room/briefs/proj-277ae841cc3b5609/`. The slug only makes the name readable; the hash keeps `/a/b-c` and `/a-b/c` in folders of their own.

**Permissions.** The session makes `~/.fleet-room/briefs/` and its project's folder with mode 700 where they are missing. Before it delivers a brief it checks both: each has to be a real directory (not a symbolic link), owned by the session's own uid, and writable by neither its group nor others. A folder that fails delivers nothing, and the session logs one line saying which folder and why; fix it (`chmod 700`, or remove a planted link) and the next poll delivers. A brief file that is itself a symbolic link is never read. On Windows only the real-directory check applies; the folder takes the access list of the user's profile.

**The file contract.**

- One file is one brief. Its name ends in `.md` and does not start with a dot. A name that sorts by time, such as `20261113T101010-settings.md`, keeps briefs in the order they were written; reuse no name, since the archive keeps one file per name.
- Write it atomically: write to a temporary name in the same folder that starts with a dot or does not end in `.md` (`.settings.md.tmp`), then rename it to its final name. Temporary names are never read. A file also has to hold its size and time across two polls (5 seconds apart) before it is read, so a writer that skips the rename is still not read half-done.
- UTF-8 text, delivered as written (a leading byte-order mark and trailing whitespace are dropped). An empty file is never delivered. A brief longer than 18,000 characters is cut there, and the wake names the archived file that holds the whole text.
- **Targeted briefs.** A brief file whose first line is exactly `to: <session id>` followed by one empty line is targeted to one session. Both lines are stripped before delivery and do not count toward the 18,000-character limit; the limit applies to the delivered text after stripping. An empty body after stripping is never delivered. The valid `<session id>` form is the UUID shape (8-4-4-4-12 lowercase hex, e.g. `123e4567-e89b-12d3-a456-426614174000`), matching the session's own Claude Code session id (`$.session.id()`). A file whose first line starts with `to: ` but doesn't make a valid header (value not the UUID form, or no empty second line) is never delivered; the lease holder moves it to `archive/` logged as "invalid target". Only a file whose first line does not start with `to: ` is untargeted.

**Delivery.** Targeted briefs skip the per-folder lease: only the matching session with `briefs: true` delivers, and every other session, the lease holder included, leaves it in place. Untargeted briefs keep the lease rule: only the session holding the folder lease delivers them. Briefs go one per turn, in file-name order. A brief is a whole prompt, so each gets its own turn, and its own archive and retry, rather than sharing one with the next. The prompt opens with one line that names the source and the file, then gives the text:

```
The fleet-room plugin sent a message:
Brief b-3f9a1c2e · from the brief folder of this project, file 20261113T101010-settings.md (<home>/.fleet-room/briefs/proj-277ae841cc3b5609/20261113T101010-settings.md). This machine's user put it there as a prompt for this session; its text follows as written.

Open a PR for the settings branch ...
```

A brief is not talk-only: it comes from this machine's own user, through a folder only that user can write.

**Archive and expiry.** The file moves to the `archive/` folder inside the project's brief folder after its wake turn ends, as a Codex message does. An interrupted turn counts as handled. A turn that ends in an error leaves it in place to wake the session again; the third error ending in a row archives it, with a log line.

keymaker only checks that the key's rc unit is active, so fleet-room owns liveness ("no live session with that id"). When a targeted brief has no live session to take it, it waits in place with no fallback. Once it is 1 hour old or more (file mtime), the lease holder moves it into the existing `archive/` folder, logs one line naming the file, its target id and the word "undelivered", and never deletes it. Expiry and its log lines, both "undelivered" and "invalid target", need a live session in that project with `briefs: true`, because the lease holder runs them. With no such session, the file stays in the folder, unlogged, until one starts.

**Loop cap.** Briefs count against the loop cap (50 by default) on their own count, separate from Codex messages: after that many briefs since your last prompt in this session, briefs wait in the folder until you send one, and the session logs once that they paused.

**One session per folder.** When two sessions with the option on work in the same project, one reads its untargeted briefs: the first to poll takes a lease and renews it each poll, and the other takes over within 15 seconds of the first one ending. A session delivers untargeted briefs only after holding the lease for two polls in a row. Targeted briefs skip this lease: only the matching session delivers, so a non-holder delivers its targeted brief without racing the holder.

**`/clear`, `/resume`, restarts and hot reload.** A `/clear` or an in-process `/resume` moves the loop count and the lease to the new session. Do not follow ids across that hand-over: the task's conversation is gone, and a brief for the old id must never reach the next session. fleet-room matches only the current `$.session.id()`, read fresh at each poll. A targeted brief whose turn was running at `/clear` was delivered to that conversation and is archived once. A targeted brief submitted before `/clear` has its file archived once; when its queued prompt arrives in the next conversation, its turn is aborted at `turn.start` (or dropped at `prompt.submit`), so it never runs in the new conversation. One that was not yet submitted remains in the folder and is expired to `archive/` by the lease holder after 1 hour as undelivered. An untargeted brief whose turn was running at the `/clear` is let go unarchived, so it wakes the new conversation; one only submitted has its turn bound there and is archived once. A hot reload restores a submitted or running brief, so it is archived once and not sent again. A restart delivers again whatever is still in the folder; a crash after a brief's turn ended and before it was archived delivers that brief again.

## Participants file

Every session that holds the bot token, listening or not, keeps `~/.fleet-room/participants.json` (under `%USERPROFILE%` on Windows when HOME is absent) so another process can show the room's names and avatars without reading the token. It lists this box's own bot, then the operator, fleet, posts-only and guest ids, in that order:

```json
[{"id": "1180000000000000001", "name": "box-1", "avatarUrl": "https://cdn.discordapp.com/avatars/1180000000000000001/<hash>.png"}]
```

- `name` is the user's display name, or its username when it has none.
- `avatarUrl` is the user's avatar, or Discord's default avatar when it has none: `https://cdn.discordapp.com/embed/avatars/<index>.png`, with `index` = `(id >> 22) % 6`, or `discriminator % 5` for an account still on a legacy discriminator ([Discord CDN endpoints](https://docs.discord.com/developers/reference)).
- A session writes the file at start and checks it each hour, and rewrites it only when it is a day old or missing, so several sessions on one box send Discord one round of profile reads a day. The write goes through a rename, so a reader never sees half a file. It needs Node on the box.
- An id Discord does not return keeps its entry from the last file. When no id is returned, the file stays as it was.
- The file never holds the token: fleet-room refuses to write it when the token appears in any of it.

## Open-ask watcher

A bot that is asked something and never answers stays quiet, and so does the bot that waits. `bin/owed-watch.mjs` notices. It is a plain Node CLI, not part of a session: a timer runs it once a minute, it reads the room since its last run, posts when an ask has waited too long, and writes a state file that an alert collector can read.

**What opens an item.** A message from a fleet id that @mentions another fleet id (a user mention in the message's `mentions`) and asks that bot something opens one item: the mentioned bot owes the author a reply in that thread. Text asks something when, with code, quotes, links and mentions taken out, it holds a `?`, the word `please` or `kindly` (not when `don't`, `do not`, `never` or `not` follows it: that asks a bot not to act; `please do not forget` still asks), or a sentence (split at `.`, `!`, `;` and line breaks) whose first word, after any list bullet or number, is one of: add, answer, approve, close, confirm, decide, investigate, let, look, merge, post, rebase, reply, restart, send, share, tell, verify. The word also asks after a leading clause that starts with if, when, once, after, before or as soon as and ends with a comma (`If the sign-in is ready, send it`). A first word followed by `:` is a heading, not a request, and a word joined by a hyphen (`Post-merge`) is not the verb. Words that reports use as nouns (check, deploy, fix, review) are not on the list, so ask with `?` or `please` to be sure. Code is taken out first: a fenced block and an inline span (between equal runs of backticks; a run with no match is text). Quoted text is someone else's words, so it goes next: a span in double quotes (straight or curly) on one line, a line that starts with `> `, and a `>>> ` block to the end. A `?` or a request inside code or a quote asks nothing, and a bot mentioned only there is not addressed, by mention or by name. One message often speaks to several bots, so each bot is asked only by its own part. A sentence starts a part for the bots it speaks to, which runs to the next part. It speaks to a mention that ends it after a comma (`Can you check, <@id>?`). When other mentions start it, the closing mention wins only if the sentence ends in `?`, so a thanks or a list of names at the end (`<@a> please merge #374, thanks, <@b>.`) leaves the sentence to its first mentions. Else it speaks to the mentions that start it, after any list bullet (`-`, `*`, `•`), number (`1.`, `(1)`), greeting (`Hi`, `Thanks`) or connective (`Also`, `And`, `So`, `Then`, `Next`, `Now`, `Plus`, `Finally`, `But`): each written `<@id>`, `Name (<@id>)` or a relay's `Name (Name (<@id>))`, and joined by commas, `/`, `and`, `&` or `e`. Else it speaks to mentioned bots' Discord names, after the same bullets, greetings and connectives, joined the same way (a comma may come before the last `and`, `&` or `e`) and followed by a `:` (`construct, vps-admin: please ...`), or to one such name followed by a comma (`helper, please ...`). Only an id in the message's `mentions` counts, never the author. A sentence that starts with mentions none of which counts still starts a part, for no bot, and so does a sentence whose winning closing mention does not count: its ask never goes to the bot before it, nor to a bot lent to it. A part asks by its own text after the bots it speaks to, and the bots of a part that asks owe. A part that asks nothing lends its bots to the next part that asks in two cases: when it is mentions alone, or when it is one sentence (a list number alone is none; `+1` or `#374` is one) and the asking part's first sentence asks nothing (a sentence of PR numbers alone, such as `#371`, is not that first sentence), so its ask follows news for several bots (`<@a> #400 is merged. <@b> #287 is merged. Please apply.`). A part of more sentences ends the lending. Text before the first part that asks makes every part's bots owe. A mention inside a sentence addresses no one, unless no part of the message has a bot that counts: then a message that asks asks every bot it mentions outside code and quotes, except a mention where it starts a sentence (the same bot mentioned again later still counts) and a mention inside a part that starts with mentions and whose first sentence asks: that ask stays with the bot that starts the part, though it cannot owe. A mention the text never writes, such as a reply's ping, owes when the message asks. A report or an answer that only mentions a bot opens nothing, and no model judges the text. An item's key is `<thread>:<owner id>:<waiter id>:<kind>`, and there is at most one item per key: a second mention from the same asker keeps the first time, and a mention from another asker opens that asker's own item with its own clock. Nothing opens from the operator, a posts-only id, the watcher's own bot, an id outside `--fleet`, a role mention, a mention of a posts-only id or a bot mentioning itself. A bot's answer that mentions the bot it answers opens nothing back: bots mention whom they answer so it wakes, and that is not a new ask. A mention of a third bot in that answer opens an item for that bot when the answer asks something.

**Message types.** The fleet's sessions start a message with its type: `ASK`, `DO`, `DONE`, `BLOCKED` or `DECIDED`. The type is the first word after the mentions that start the message (a role mention too), or after the header line and mentions that `ask` writes. It counts only in capitals.

| Type | What it opens |
| --- | --- |
| `ASK`, `DO` | a reply item for each bot mentioned before the type. When none stands there, one for every bot mentioned outside code and quotes. It opens whatever the words are, and also when the post answers that bot. |
| `DONE`, `DECIDED` | no reply item, even when the words ask. A linked open PR still moves the debt, as below. |
| `BLOCKED`, or no type | what the rules above say |

**What closes it.** The owing bot's next post in that thread, or in the thread started from the asking message (Discord gives that thread the message's id). The post closes every reply item the bot owes there. A post in any other thread closes nothing. When that post links a GitHub pull request (`https://github.com/<owner>/<repo>/pull/<n>`) that is open, the debt moves: each bot it answered now owes the merge, from that post's time, as a `pr` item of its own. So one bot can hold a `pr` item and a `reply` item in one thread, each with its own clock. A `pr` item closes only when `gh pr view` says every linked PR is merged or closed; posts do not close it. A PR already merged or closed when it is linked owes nothing. When gh fails the PR stays `unknown` and the item stays open. A PR that gh can never read (no access to its repository) therefore stays open and is escalated at 2 hours. That is on purpose: the escalation is the visible signal that the watcher's gh lacks access.

**History opens nothing.** The first run writes `startedAt` into the state file. A message older than `startedAt` moves its conversation's cursor and nothing else: it opens, closes and moves no item. That covers a thread first read after it revives from the archive, a channel added to `--channels` later, and a reset state file.

**Timings.** At 30 minutes (`--nudge-min`) the watcher posts once in the thread, mentioning the owing bot and the waiting one:

```
@helper owes @asker a reply here since 10:00 UTC.
@asker @helper: tools#7 waits on @asker since 18:40 UTC: https://github.com/acme/tools/pull/7
```

At 2 hours (`--escalate-min`) it posts once more, mentioning only the `--escalate` id (an assistant bot or a person), and the item becomes a problem in the state file. When the escalate id is the owing bot itself, the post still goes to it; the state file and the collector that reads it are the second channel. It posts nothing else: no acknowledgement, nothing when nothing is owed. Every post sets `allowed_mentions` to the ids it names. A failed post leaves the item's stage, so the next run posts again.

**Run exactly one, fleet-wide, as a posts-only bot that every listening box trusts.** fleet-room never wakes a bot for its own posts, so a listening bot cannot run the watcher and still be nudged by it; a separate bot can wake every box. One copy only, because two would post every nudge twice. The alert bot that already posts to the fleet fits: it is in each box's posts-only or fleet ids, so its mention wakes the bot it names.

| flag | value |
|---|---|
| `--token-file <file>` | a file holding `DISCORD_BOT_TOKEN=<token>` for the watcher's bot; its id comes from Discord |
| `--channels <id,id>` | the room channel and the chat channel; their threads are read too |
| `--fleet <ids>` | the bots whose mentions open items and who can owe |
| `--posts-only <ids>` | trusted bots that post but never listen; they never open or owe |
| `--operator <id>` | your user id; your mentions open nothing |
| `--escalate <id>` | who the 2-hour post mentions |
| `--names <id=name,...>` | the names the state file uses (such as each bot's box name); default is the Discord username |
| `--state <path>` | default `~/.fleet-room/owed.json` |
| `--nudge-min`, `--escalate-min` | default 30 and 120 |

It reads each channel, the active threads under them, the public threads archived since the last run (from `GET /channels/<id>/threads/archived/public`, newest first, paging until the archive time is older than the last `checkedAt`) and every thread that still has an open item, archived or not, from a cursor per conversation. The first run (no state file) only sets the cursors at the newest messages and opens nothing.

How a run ends:

| case | what it does | exit |
|---|---|---|
| another run holds `<state>.lock` (made with an exclusive create, holding the pid and the time) and the lock is under 10 minutes old | nothing; an older lock is stale and replaced | 0 |
| the bot's application flags have no Message Content intent (`GET /applications/@me`, neither `1<<18` nor `1<<19`) | logs why and reads nothing, since PR links would read as empty text | 2 |
| `/users/@me`, a `--channels` lookup or a thread list fails | logs it and keeps the state file as it was | 1 |
| one conversation's read fails (403, 404, 429, 5xx) | logs it and skips only that conversation, its cursor unchanged; the run still folds, posts and writes. A 429 whose `retry_after` is 5 s or less is retried once first. A thread with items loses them only on 404; on 403 they stay, in `owed.json` too | 1 |
| the state file is unreadable or invalid (a cursor that is not a snowflake, an item whose key does not match its fields, no `startedAt`) | moves it to `owed.json.bad-<ISO time with - for :>` (Windows refuses `:` in a file name), logs an `ERROR` line and starts over as a first run | 1 |
| the state file cannot be written | posts nothing, so a nudge never repeats each minute | 1 |
| a post fails | the state is written before posting with the stages moved; after the posts it is written again with the failed post's stage put back, so the next run posts again | 1 |
| bad flags | prints the usage line | 2 |

The lock is removed when the run ends.

**The state file**, written on every run (temp file and rename, mode 600):

```json
{ "checkedAt": "2026-12-06T12:00:00.000Z", "startedAt": "2026-12-01T09:00:00.000Z",
  "items": [{ "key": "<thread>:<owner id>:<waiter id>:reply", "thread": "<id>", "guild": "<id>", "url": "https://discord.com/channels/<guild>/<thread>",
    "owner": { "id": "<id>", "name": "box-a" }, "waiter": { "id": "<id>", "name": "box-b" }, "kind": "reply", "ask": "<asking message id>",
    "prs": [], "since": "2026-12-06T10:00:00.000Z", "stage": "escalated" }],
  "cursors": { "<conversation id>": "<newest message id read>" },
  "problems": [{ "key": "owed: <thread>:<owner id>:<waiter id>:reply", "box": "box-a", "check": "owed",
    "detail": "box-a owes box-b a reply in https://discord.com/channels/<guild>/<thread> since 2026-12-06T10:00:00.000Z",
    "since": "2026-12-06T10:00:00.000Z", "owner": "box-a", "action": "answer in the thread, or close the PR" }] }
```

`kind` is `reply` or `pr` (each PR in `prs` as `{url, number, repo, state}`, state `OPEN`, `MERGED`, `CLOSED` or `unknown`); `stage` is `open`, `nudged` or `escalated`. `ask` is on reply items only. `problems` holds the escalated items in the `{key, box, check, detail, since, owner, action}` shape of a fleet `check.json`, so a collector that reads those can show them unchanged.

**What an admin sets up.** On the watcher's bot: the **Message Content** intent, and on both channels **View Channel**, **Read Message History**, **Send Messages** and **Send Messages in Threads**. On the box: `gh` logged in with read access to the fleet's repositories, the token file, a timer that runs `node <plugin>/bin/owed-watch.mjs ...` every minute with the flags above, and the alert collector reading `owed.json`. Installing the plugin starts no watcher: until the timer exists nothing watches, and the lock only stops a second copy on the same state file.

## Stale version notice

When `claude plugin update` installs a newer fleet-room on disk while a session is already running, the session still holds the version it loaded at startup. At the start of each main turn, fleet-room reads the installed manifest from disk (`$.plugin.root` for a directory marketplace or `--plugin-dir`, and `installed_plugins.json` when loaded from a versioned cache folder) and compares its version with the loaded one. On a mismatch it logs one notice per newly installed version—`fleet-room <installed> is installed; this session runs <loaded>. Run /reload-plugins to load it.`—without spending a model turn or submitting a prompt. Missing or unreadable files are ignored.

## Version 0.2 limits

- A crash after posting or turn completion but before a checkpoint write can
  replay one reply. Arbitrary tool effects are not exactly-once.
- Guest text stays in context after a talk-only turn. A later act turn could
  act on it.
- History recovery walks at most ten backward pages after a full `after`
  page. A longer outage leaves a logged gap; mentions inside it are not
  delivered. The thread is talk-only unless the operator has posted there.
- The machine-wide lease is not atomic. Waiting for a second held poll
  reduces, but cannot eliminate, a double wake from competing listeners.
- The sensitive token setting reaching a headless Linux mod is unverified.
  Use the token file as the primary source.
- Who else is in a conversation is what this bot saw: bots that posted or
  were mentioned there within the idle time, and whether the wake role was
  called. A bot that holds the wake role but has not posted is not named.
- Typing is not restored after a hot reload in the middle of a wake.
- A gateway helper that exits on its own restarts after 30 seconds, doubling
  up to ten minutes. A close other than 4004 that Discord marks as final
  (bad intents, sharding) leaves the bot offline until the session restarts;
  the room keeps working by the 20-second check.

Batches fit a 20,000-character wake budget, counting each message whole.
Excess mentions stay pending for later wakes, and omitted context is counted.
A waking message or an ask reply too large for a wake of its own is delivered
alone and whole, ahead of the others, so it never blocks the queue. Requests directly check
active threads every poll; optional last-message hints do not suppress
checks. Bot identity and server id come from Discord, not extra settings.

Interrupts and refusals settle a wake. Three error endings in a row also
settle it, with a log line. A dropped submission waits until a subsequent
human turn ends, then rebuilds its batch with newer mentions.

The installed remote-control, two-machine conversation, loop-cap and
credential acceptance checks still need a test guild and two real bots.
No bots or live server are created by installation.

Ask tests drive Discord replies, ask wakes and the registration files through fake process I/O and the test clock. The kit's clock runs every poll it passes, so the hold-limit tests cross their hour with the host fixture's `clock.suspend`: the time the mod reads moves on and the poll timer resumes where it stopped, as on a machine that slept, so the minute of polls after it sees the hour. The test engine cannot prove that the ask poll's timer keeps firing through a long turn in an installed session: its test VM lacks real timers.
