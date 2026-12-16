# Members

Manage room members: invite local apps or model APIs, resume existing sessions, change models and permissions, choose a host, or let an already-open local AI conversation join manually.

On the Room tab you can update several members in succession. Access, model and attendance changes appear immediately. If a save fails, the page restores the previous setting and explains why.

## Invite members

### Steps

1. **Add a local app.** When creating a room, open “Who takes part” and choose a configured app in the “Subscription” row under “Add AI”. In an existing room, select “Invite AI” from the right sidebar or under **Room → Members and settings** in the tabs at the top of the room. Choose one or more members and select “Invite”. You can add several members from the same app, each with its own session. The “Subscription” and “API” rows have separate “Manage” buttons for reordering. Unconfigured cards are grey and appear last in their row.
2. **Add a role preset.** Choose a preset from “Presets” below “Add AI”. When creating a room with a project or inviting members into a room with project folders, use “Project presets” to choose a preset from the main project or an extra folder. A preset supplies the description, private prompt, project access, and model. A preset member is started by the service (a new or resumed session) and cannot use “Manual start”. Only preset cards have a “Platform” control on the back. It appears above “Link” when both are available. Switching platforms keeps the card’s role description, private prompt, and preset skills, and uses the new platform’s default connection and model without changing the saved preset. Select “Manage” to drag presets into a new order or remove presets from a writable location after confirmation.
3. **Add a model API.** In the “API” row under “Add AI”, choose “Anthropic API”, “OpenAI API”, “DeepSeek API”, Qwen, or “Custom API”. Official cards fill in the service address. Local software cards such as Claude and Codex offer only CLI or App connections. For the Google Gemini or xAI Grok API, choose “Custom API” and enter the address and protocol. Existing API members keep their original settings.
   After upgrading, API defaults previously saved under Claude or Codex move to “Anthropic API” or “OpenAI API” respectively. Settings already on the dedicated cards are not overwritten.
   Local API members on unrestricted tasks can read an overview, messages, events and attachments from another room on the same site by room ID, except on a [self-hosted site reached beyond loopback](../deployment.md#python).
   An API member can spend up to 45 minutes on a room task. It also stops after 15 minutes without model or tool progress. The execution card shows the reason.
   When resuming a session through the Anthropic protocol, CoDiscuss asks the server to skip old thinking blocks whose signatures no longer match because the earlier conversation changed, if Pi's model catalog marks the model as compatible. Supported models include Claude Sonnet 5.5, Opus 5 and 5.5, Haiku 5.5, and Fable 5.1 and 5.2. You do not need to start a new session or change settings, but a custom gateway must support this Anthropic feature.
   To troubleshoot, open “Runs” in the room sidebar, choose “Waterfall”, and open “Run diagnostics” for the run. The room service records the last heartbeat, while the member’s software reports the last model or tool activity. Model request retries, adapter restarts, and runner redelivery have separate records. An interjection confirmation time requires a matching receipt from the software. Older runs and software without the relevant data show “Unknown”.
4. **Configure and check the API.** Flip the card using its “Settings” area and fill in “Address”, “Protocol”, “Key”, and “Model”. You do not need to say whether the model reads images: images are sent by default, and if its API refuses them the run retries without them and that model gets no images afterwards. Select the lightning button to check the configuration. “Check passed: the model responded” means it is ready. Select “Done” to return to the front of the card.

In an existing room, open **Room → Members and settings** and choose “Copy” on a local member's card (under “More actions” on a phone). The new member keeps the software, connection mode, model, effort, speed, room project access, description, and private prompt. Its display name gets a number, such as “Reviewer 2”. It does not inherit the original session, chat memory, or individually approved tools. Copying works from paired devices and is unavailable while a guest is present.

### Save and reuse project presets

When you reopen the new-room panel, an API member added from a preset or workflow uses the connection configured for that platform on this computer. The member uses the model specified on the card, or the platform default if the card leaves it blank.

On the back of a member card, select the bookmark to “Save as preset”. In “Save as expert preset”, under “Save to”, choose “Global” to reuse it across projects or “Project” to keep it with a project. If several folders are writable, choose one under “Target project”. On a card added from a preset, select “Update preset” to save changes. To edit the skills of a preset that has them, open “Advanced settings” on the card.

Presets carry no project permission: a member added from a preset starts read-only like any other, and you raise it on the card when needed. You can use presets from read-only project folders and save changes to a writable location.

### Digital Life Khazix

Add “数字生命卡兹克” from “Presets” to check assumptions, challenge a proposal with counterexamples or review a project. This advisor defaults to Claude Opus and draws on Khazix’s public posts. It does not represent the author. The first launch after installation or upgrade adds it to your global presets unless the ID is already taken. Deleting it prevents automatic reinstallation.

### Poteto Advisor

Add “土豆姐” from “Presets” to sharpen a vague brief before implementation or audit repository guardrails after a failure. This advisor defaults to Claude Opus and draws on Lauren Tan’s (@poteto / pstack) public posts. It does not represent the author. The first launch after installation or upgrade adds it to your global presets unless the ID is already taken. Deleting it prevents automatic reinstallation.

### Senior Designer

The built-in “高级设计师” preset handles the visual design and layout of websites, documents and slides. Add it from “Presets” like any other preset. For a new page or document it first asks Juice to set the style, one version by default and several only when you want more than one direction; later pages extend the chosen style without calling Juice again. Before delivery it replaces placeholder content in the design with real content and checks desktop and mobile layouts. When this computer has a Juice key under “Taste model” (see [Rooms](rooms.md)), the key goes only to Senior Designer members. Without a key the preset can still join; it designs on its own judgment and says that Juice was not used. Each Juice generation takes about 1.5–4 minutes and is billed to the Juice account.

Claude takes this role by default. To use another app, select “Advanced settings” on the back of its card when creating a room or inviting members, then choose an app set up on this computer under “App”. The role, prompt and skills stay; model and effort return to defaults. The card switches to the new app at once, and later additions from “Presets” use it too. Senior Designers already in a room are not affected.

## Observer seat

In member management, the room owner can use “Make observer” to assign or replace the observer and “Remove from observer seat” to clear it. The observer must be an active non-host member whose software can enforce read-only access to the project and any additional directories it can reach. For software projects, start with the “架构师” preset and choose a connection that can enforce read-only access.

For other settings, create a preset such as a target user, screenwriter, or reviewer. A member using that preset can take the seat if it meets the same read-only requirements. The host cannot change the observer’s settings, remove them, or interrupt them.

You or the host can mention the observer to ask for advice. It does not take implementation tasks. When the task ends, the observer checks all batches returned to the host with file changes in one pass, without blocking the host or using a task round. No file changes means no automatic check. During a Goal, the check waits until the Goal ends or waits for your confirmation. The observer posts a single observation if it finds an issue. An automatic check with no findings shows “Looked, no findings” on the execution card without posting a message.

Like the host, the seated observer can read execution details in this room, including file paths and whether a write was recorded. These details exclude patch contents and private chats. Removing the observer from the seat immediately revokes access to other members’ execution details.

From the CLI, read the seat and revision with `codiscuss room observer ROOM`, then pass `--revision REV` and either `--member NAME` or `--clear` to change it.

## Resume an existing session

Use “History” to bring context from an existing local AI conversation into a room. This is supported by Claude Code, Codex, Doubao CLI, and Gemini (the Antigravity CLI, `agy`).

### Steps

1. Add a member while creating a room or inviting AI, then change the member card’s launch mode to “History”.
2. In the session picker, browse sessions by date, search by keyword, and choose whether to show only sessions for the current project or all sessions. Select a session to preview its latest messages.
3. Select the session with “Resume this session”, then finish creating the room or inviting the member.

### Notes

- For Claude Code, Codex CLI, and `agy`, the local service copies the selected session and continues in the copy. Room messages are kept in that copy.
- Doubao CLI lists only sessions with a verified local directory. Room turns are written to the selected session. Avoid using it in a terminal while the room is running it.
- Codex App uses the selected conversation directly. It does not create a copy.
- Antigravity CLI keeps the selected session’s original project directory and `agy` permissions. The room’s project permissions do not apply to it.

## Change a model, name, or private prompt

- **Model and reasoning effort.** Set these on the back of a member card when creating a room or inviting a member. In an existing room, open **Room → Members and settings** in the tabs at the top of the room and find the member. Change the model or effort, or select “Refresh list” to fetch the catalog again. The slider labels each available level and highlights the current one. “Default” lets the software choose. If effort cannot be adjusted, the same area explains why. Changes take effect on the next run. Software that offers speed tiers (such as Codex CLI) also lets you choose “Speed” in the same place (“Default”, “Standard”, “Fast”, and “Ultrafast”). Options unavailable for the selected model are disabled. Switching models clears an unsupported tier, and “Reset to defaults” returns to the software’s native setting. For app connections, choose the model and effort in the app itself. Where supported, you can switch between CLI and app connections here. A manually connected member that is now woken by this computer shows “Existing session” next to its connection. It keeps its original session’s project access, but you can still change its model and effort here. While its own window is open, tasks go straight into that window and run with the window’s model; this setting applies once the window is closed. Until a change has been used, the model field shows the model that last ran followed by “(set to …, applies from the next run)” or “(set to …, applies once its own window is closed)”.
- **Scroll the settings on the back of a member card.** The card stays square when flipped. A fade at the bottom means there are more settings below. A thin, draggable thumb appears while you scroll, hover, or focus a setting without taking up any space. Speed labels may be shortened on narrow cards. Hover over a speed option to see its tooltip.
- **Display name and role description.** Open the member menu in the right sidebar and select “Name and description”. When adding a member, use the name and description button on the card. On cards that flip, these settings are on the back. Change the room display name and role description. Inside a room there are quicker ways: double-click a member’s name in the right sidebar or on the members and settings page to rename it in place (Enter or clicking elsewhere saves, Esc cancels). Member rows in the right sidebar do not show descriptions: point at a member with the mouse and its member card floats out on the left with the description and an “Edit name and description” button; on a phone or tablet, tap the member row and the menu that opens shows the description at the top. In the editor, click a common kind of work to add it. The host and smart scheduling use the description to route work. You can also save it as the app’s default description.
- **Private prompt.** When creating a room or inviting, flip the member card and select “Expert prompt” on its back. For a member already in the room, open **Room → Members and settings** at the top of the room, find the member, and select “Expert prompt” in the buttons at the bottom of its card. Write instructions for this member alone, such as “Start with the conclusion”; they apply from its next wake-up. This does not change its permissions. A member from a workflow shows its prompt read-only; change it in the workflow. Manually started and external members have no private prompt.
- **Shared prompts.** Prompts shared by all members or specific to a platform (also applying to hosts, presets, and workflow members on that platform) precede a member’s private prompt at the next wake-up and leave the tool’s `CLAUDE.md` and `AGENTS.md` unchanged. Inspect them with `codiscuss launch prompts list` and update them with `set --file FILE`.

Fast and Ultrafast show a lightning badge on expert cards, room member cards, and the room’s right panel. The badge also appears when acceleration comes from the software default. If the current model does not support the chosen tier (for example, the member follows the software’s default model and that default changes to one without Ultrafast), the member runs at the fastest tier the model supports. The badge shows that tier, and the model field shows “Ultrafast unsupported”.

## Host strategies and prompts

The owner can make changes locally or from a paired device. “Experience” in the left sidebar holds two documents for the host—**Strategy** and **Memory**. Changes apply from the host’s next run without interrupting work in progress.

- **Strategy document.** A sectioned document written one sentence per line, with six fixed level-2 headings: `通用` (General), `均衡` (Balanced), `求快` (Fast), `深入` (Thorough), `省 Token` (Save tokens), and `附录：模型顺位` (Appendix: Model rankings). CoDiscuss ships an official default draft. Lasting requirements from the owner—how to split work, when to run in parallel, and named assignments such as who handles the front end or reviews—belong in Strategy. Lines are numbered, and lines that differ from the official draft are marked.
- **Memory document.** A local list of dated observations, one per line, ending with an expiration date in the form `〔至 YYYY-MM-DD〕` (inclusive, in the local date of the computer running CoDiscuss). Memory has no official version. Expired lines are no longer sent to the host and appear dimmed on the page so you can extend or delete them; lines are never deleted automatically. Live status such as remaining quota or whether a member is busy is read directly from member status and not written into Memory.
- **Choose a room strategy tier.** Pick a tier (“Balanced”, “Fast”, “Thorough”, or “Save tokens”) under “How to work (optional)” when [creating a room](rooms.md), or under “Room” → “Collaboration settings” in an existing room. When waking the host, CoDiscuss sends only the General section, the section for this room’s chosen tier, the Model rankings appendix, and non-expired Memory lines, keeping their original line numbers. Priority is: your current request > Strategy > Memory.
- **Edit directly.** Open “Experience” in the left sidebar, choose the “Strategy” or “Memory” tab, select “Edit” at the top right, and save to create a new version. Saving for the first time activates version 1 of the documents, and legacy per-item experience entries stop being sent to the host.
- **Dispatch citations.** When the host assigns work based on lines in Strategy or Memory, it cites the version, document, and line range (such as `v1:strategy:12-14` or `v1:memory:3`), and CoDiscuss stores a snapshot of those lines as they stood at the time. Later edits to the documents do not alter the cited text on earlier dispatch cards.

### Confirm a proposed edit under a message

When you state a lasting requirement in a room or in MOSS, run “/” → “Summarize lessons”, or when an AI proposes recording a dated observation, the host or MOSS places a **confirmation card** directly under that message (proposals do not queue up as a to-do list on the Experience page).

- The card shows whether the change targets Strategy or Memory, the line numbers, and the before/after text (new Memory lines default to expiring in 14 days, which you can adjust before confirming). Select “Confirm” to apply the change as a new version, or “Dismiss” to leave the document unchanged.
- Each card records its base version and original lines. If those lines changed before you confirmed, CoDiscuss will not overwrite them silently; the card displays the original text, the current lines, and the proposed text so you can explicitly replace the current range or dismiss the card.
- After stopping, withdrawing, or rewinding, select “Add a reason” if it appears on the card, or open “Add a reason for withdrawing or reassigning” from a dispatch card’s actions menu for later review.

### Version history and restore

Select “Version history” at the top right of “Experience”. Each save to Strategy or Memory records a version (with a version number, a one-line summary, and a timestamp) in a dedicated Git repository on the computer running CoDiscuss. Without Git, you can still edit and save both documents normally, though version history, diffs, and restores are unavailable.

- Select any version to compare its Strategy and Memory text against your current documents.
- Use “Mark as stable” to flag a known-good version, or remove the stable mark.
- Restoring a version writes both Strategy and Memory back to that version’s contents as a new version while keeping earlier versions in history.

For command-line instructions, see [Experience documents and version history](cli.md#experience-documents-and-version-history).

### Shared member prompts and per-model host advice

- **Shared member prompts.** Prompts shared across all members or for a specific platform precede a member’s private prompt from the next wake-up without modifying the tool’s `CLAUDE.md` or `AGENTS.md`. Inspect or update them with `codiscuss launch prompts list|get|set`.
- **Per-model host advice.** Bundled advice keyed to specific host models (shared across effort levels of the same model) can be inspected with `codiscuss launch prompts rule-list` and managed with `rule-enable`, `rule-disable`, `rule-set`, `rule-reset`, `rule-add`, and `rule-delete`.

## See context and usage limits

- **Context.** It belongs to each member's own session. After each run, the room records how much of it is in use, shown as a thin progress bar with a percentage, fuller as more is used: grey normally, amber from 80% and red from 95% (software usually compacts before it is full) (rings only ever mean account limits, so a bar is always context): at the end of the member's status line in the right sidebar's speaking order, on the “Context” row at the end of each member card on **Members and settings**, and under the private chat's input box. It is not shown on a working card, since it is read only after a run ends. Click the bar to see the tokens used against the window size. When the window size is unknown nothing is shown in the right sidebar, and the member card and private chat only say “489K used, window size unknown”.
- **Account usage limits.** How much is left in the 5-hour, 7-day or other windows and when each resets; a prepaid model API shows its balance. Limits belong to an account, so several members of one software show it once: the right end of the grey line under the message box shows the accounts above the display line, each account given two figures with the windows named once at the end (such as “Claude 65% / 33%　Codex ∞ / 45%　Gemini ∞ / 5%　5h / 7d”; a model group shows by its group name; ∞ where there is no such limit, — where nothing was read yet). Clicking it opens a table with one line per account: the subscription tier appears beside the account name (read automatically for Claude Code and Codex; for software that does not report its tier, such as Antigravity CLI, managers can click the configuration button at the end of the row to pick or clear a tier from the dropdown, synced across all rooms and paired devices and used in **Analytics → Subscription usage**); account names and remaining percentages align left within their columns, while plans, reset countdowns and model group labels align right. The 5h column shows hours and minutes (e.g. 2h 15m). The 7d column shows days and hours (e.g. 6d 23h), switching to hours and minutes in the final day. The bar shortens as the limit is used, turns amber at 20% left, and stays an empty track at 0% while the red 0% carries the warning. Managers can drag an account by its handle or move the dashed display line with the eye icon. You can also focus a handle or the display line and use the up and down arrow keys. The first three accounts are shown by default. Once saved, only the accounts above the line are shown, and you can move all of them below it. The selection and order apply to all rooms and paired devices. The send and new-line keys appear when you point at the send button. A member's line carries no limit figures and no warning when one runs low, only “Limit used up · back at 14:00” once used up. Phones hide that grey line, and on tablets or narrow windows the limits leave it too; instead a button sits on the right of the message toolbar, just before the read-aloud button with a pair of rings for each account above the display line, in the same order (an account with only a balance gets none): the outer ring is 7 days and the inner ring 5 hours, with green arcs that shorten as usage rises, amber at 20% left, and a red track when used up, dashed where there is no such limit. If no accounts are selected or none has rings, a gauge icon still opens the full table. On phones the panel spans the screen from edge to edge. When creating a room or inviting a member, the front of the member card has a “Usage limits” row to help choose the software. A group with a 7-day window but no 5-hour one shows “5h no limit”.
- **Token usage.** At the end of the answer card's “Process” row (or a “Usage” row of its own when there is none), the tokens that turn took are given; click it for the cache hit rate and the uncached input, cache reads, cache writes and output.
- **Colours.** The context bar is grey normally, amber from 80% used and red from 95%. For account limits, the table bar is grey and the mobile rings are green while there is room, amber at 20% left or less, and at 0% left the numeral and mobile ring track turn red (the table bar stays an empty track), since the next task would fail.
- **Refresh usage limits.** Opening the usage table as the room owner checks once. Select “Refresh usage limits” in its upper-right corner to check again. The computer does the reading for both the local page and paired devices, while the table keeps its previous readings visible. A window past its reset time shows “Reset” and is treated as unused until the next reading. Values older than one hour are dimmed, and hovering shows when they were read. There are no background timer reads. When the software says it is signed out, that account’s row shows “Signed out” instead of the old readings, and the next reading after you sign in again in the original software restores it. If another account signs in to the software, the next reading drops the previous account’s readings, its manually chosen plan and its history on the statistics page, so two accounts are never mixed (only a one-way fingerprint of the account is reported, never its email or ID).
- **Where the readings come from.** Supported tools also check the account after a member finishes a turn. Claude Code’s official `/usage` reports account-wide and model-specific windows such as Fable without reading sign-in credentials. A model-specific limit only affects the matching model. If a member has not reported an execution model, its configured model is used to check for exhaustion. If neither is known, only account-wide limits apply to the indicator. Codex CLI uses its official protocol, and Antigravity CLI waits six hours after a failed read. Among model APIs, only DeepSeek’s official address reports a balance after a member turn. The CLI refresh control in the table does not query API balances. The host can see the same readings in the room state.

## Set the host, pause participation, invite back, or remove

The Room tab lists present members first. Members who have stepped away appear in a separate group below, expanded by default. Select its heading to collapse or expand it. Each card still offers actions such as inviting the member back.

To change the default speaking order, drag a present member’s handle on the left of the card (along the left edge on desktop, or before the avatar in the card header on phones) and release it at the insertion line. With the handle focused, press Up or Down to move the member one place. Press Esc during a drag to cancel.

- **Choose the host.** When creating a room, select the crown on a member card. In an existing room, open the member menu and select “Make host”. Changing the host during a discussion pauses it. “Make host” transfers queued work but does not wake the new host to handle the previous host’s failed runs. The new host's project access is raised to match the previous host: it gets the highest level its own software supports that does not exceed the previous host's (for example, if the previous host had “Automatic” and the new host's software has no such level, it gets “Can write”). Access is only ever raised, a notice in the lower right says what changed, and the previous host keeps its own. If the previous host uses a borrowed session that keeps its own permissions, a desktop app, or a manual connection, its permissions are managed outside CoDiscuss and are not guessed; when the new host’s access is managed by CoDiscuss and can still be raised, a notice in the lower right lets you know it stayed at its current level. Adjust it in the member table if needed.
- **“Leave”.** In the right sidebar, open the member menu and select “Leave”. The member becomes “Away”, stops receiving work, and its pending requests are canceled. Its session is kept.
- **Invite an away member back.** Select “Invite” from that member’s menu, or open “Invite AI”, select the away member, and select “Invite”. The member returns with its existing session.
- **“Remove”.** In the right sidebar, open the member menu and select “Remove” to take the member out of the room. During a discussion, the current host cannot leave or be removed.
- **Edit multiple members.** Under “Speaking order” in the right sidebar, open a member’s three-dot menu and choose “Select”. Check members or choose “Select all”, then right-click any selected member or open their three-dot menu. External members are excluded. Revoke their access from their own menus.
  - You can change project access across apps. Model, reasoning effort and speed require the same app or API configuration. Only options supported by everyone are available. Effort and speed depend on each current model. Members stay selected after changes.
  - Deselect the host to use “Leave” or “Remove”. “Leave” keeps sessions. “Remove” requires confirmation. Either action ends selection on success. You can also choose “Cancel” or press Esc.
  You can also hold Ctrl (Cmd on Mac) or Shift and click a member row to enter selection mode and select that member. While selecting, hold Shift and click another member’s row or checkbox to select (or deselect) all selectable members in the range, or click normally to toggle a single member.

## What project permissions can enforce

Project permissions are set per member and default to “read-only”. The available levels are “read-only”, “Can write”, “Automatic”, and “Full access”. Unsupported levels appear disabled. For a member already in the room, switch it in the right sidebar under the member menu’s “Project files”, or on the “Room” tab under members and settings; the change applies from its next run and keeps its session.

Read-only members can edit drafts and extra folders marked writable, but not the main project. Attachments that come with a task are readable individually, without opening the entire attachment cache. A CoDiscuss download during a run with no destination specified goes to the task’s accessible temporary folder, or to its draft folder if there is no temporary folder.

| App or connection | Available levels | What the permission actually enforces |
| --- | --- | --- |
| **Codex CLI** | Read-only, Can write, Automatic, Full access | When the native sandbox is available, both Read-only and Can write can run commands in it. Only Can write can edit the main project. Both protect read-only extra folders and can read outside the project. Automatic lets the app review actions. Full access disables the sandbox and does not guarantee protection for read-only extra folders. Sandboxed commands may still change remote data through signed-in accounts. |
| **Model API** | Read-only, Can write, Full access | Read-only and Can write use Pi’s file tools and run only the CoDiscuss subcommands listed in the task. Full access allows general commands. Native edits still protect read-only extra folders and other protected locations, but general commands are not subject to that check. Existing Can write settings are not upgraded to Full access. Windows requires Git for Windows and reports the run as not delivered if it is missing. Borrowed members have separate limits. |
| **Claude Code CLI** | Read-only, Can write, Automatic, Full access | Read-only and Can write can run only the CoDiscuss subcommands listed in the task. Only Can write can edit the main project. Automatic lets the app review actions. Full access skips confirmation and does not guarantee protection for read-only extra folders. |
| **Gemini (Antigravity CLI, `agy`)** | Read-only, Can write, Full access | Read-only and Can write use session-level rules and run only the CoDiscuss subcommands listed in the task. Only Can write can edit the main project. Automatic is not available in background runs. An out-of-scope read or a command that is not allowed interrupts the run. CoDiscuss tries to resume the same session with guidance on how to correct it. Full access does not guarantee protection for read-only extra folders. |
| **CodeBuddy Code CLI (WorkBuddy’s engine, `codebuddy`)** | Read-only, Can write, Automatic, Full access | Read-only and Can write run only the CoDiscuss subcommands listed in the task (a local hook also blocks the read-only commands CodeBuddy would allow on its own), and only Can write can edit the main project; read-only and skill folders are protected. Automatic uses CodeBuddy’s built-in review model. Full access skips approval, though high-risk commands may still be refused in background runs, and does not guarantee protection for read-only extra folders. Set the member to the native build, `%LOCALAPPDATA%\codebuddy\bin\codebuddy.exe` (installed with `codebuddy install`). A message sent during a run interrupts its current step, including a running command, and it then answers the message. |
| **Grok Build CLI (preview)** | Read-only, Can write, Automatic, Full access | Read-only and Can write use Grok's tool rules for edits and shell commands. Both allow reads outside the project. On Windows, existing directory junctions can let writes cross the boundary. Automatic uses Grok's command reviewer, and read-only extra directories may still be modified. |
| **TRAE CN** | Full access only | The desktop agent can change files outside the project and in extra folders marked read-only. Grant this permission only for trusted projects. |
| **TRAE CLI** | Full access only | Commands can modify files outside the project, including extra directories marked read-only. Use only with trusted tasks. |
| **Doubao CLI** | Full access | Headless mode cannot enforce read-only access. Full access skips approvals and requests unrestricted network and file access. |
| **DSH (DeepSeek Harness)** | Read-only, Can write, Full access | Read-only and Can write accept one CoDiscuss room command at a time. File tools write only to directories granted for the task. Both levels allow reads outside the project. |
| **Codex App, Antigravity App, and manual connections** | Existing app settings | The service cannot enforce permissions outside the app. The task states the requested limits, but the app’s settings determine actual access. |

When a member’s working directory is outside all room project directories, it works in its own directory. Check the member card’s room-directory permission. If it says “read-only (asked in the task only; not enforced)”, the app may still write to a room directory. Actual enforcement depends on the connection, permission level, and sandbox availability.

Read-only and Can write members in regular rooms can still look up web pages. Model API members need a configured search service to search the web.

If an operation is blocked, check “Denied operations” on the corresponding card. You cannot approve individual operations there. If the task really needs broader access, change the member’s permission level first. On a standalone failure card, “Retry” immediately reassigns the original request to the same member. In a reply card’s run report, “Resend” puts the original message in the composer without overwriting an existing draft, so you can review it before sending.

## Grok Build CLI preview

Install the official Grok Build CLI 2.x on the connected computer. In a new terminal, check `grok --version`, then run `grok login` and finish in your browser. Run `codiscuss setup --clients grok`, or select “Grok Build CLI” in the local Grok settings and enter the full executable path (typically `%USERPROFILE%\.grok\bin\grok.exe` on Windows). Select that connection for the member and choose a project access level. The four levels were tested with a signed-in session on Windows 2.0.13.

“Read-only” and “Can write” both allow file edits in drafts, writable knowledge directories, and writable extra directories. The shell allows CoDiscuss room commands. “Can write” also allows file tools to edit the main project. Conservative guest mode, MOSS group windows, and restricted external lending require enforced read-only access, which Grok's tool rules cannot provide.

Keep the project directory the same when resuming a conversation. A room branch from the latest state copies the conversation on its first run. A branch from an earlier message starts a new conversation for Grok. Room rewind keeps the original Grok conversation. Open-window control and mid-turn steering are unavailable.

The Grok CLI also reports the plan, quota used, and next reset. When Grok omits the period, the interface shows the generic quota label. Completed executions show uncached input, cache reads and writes, and total output tokens. Context usage is shown for turns with one model call. Version 2.0.9 on Windows did not enforce its native read-only and workspace sandboxes in testing.

You can browse local sessions with a recorded project directory. Previews use the CLI installed in its default location. Grok supports private chat and context compaction. After changing a member system prompt, an existing Grok session may retain the old prompt. New sessions use the new prompt.

By default, `setup` installs the room skills in `~/.grok/skills/`. Grok can also read the absolute skill paths listed in its task file. In a trusted project, Grok loads `AGENTS.md` and `.grok/rules/*.md` from the repository root down to the working directory. It also discovers `.grok/skills/` and `.grok/agents/` along the same path. To enable these files, open the project in Grok’s own terminal and grant folder trust. Put user-level rules in `~/.grok/AGENTS.md` and custom subagents in `~/.grok/agents/`. CoDiscuss passes member system prompts through the session, so you can maintain Grok’s rule files separately.

Choose a model from the Grok member card or the sidebar member menu. The list follows the signed-in Grok account, and the effort picker offers only the levels supported by that model. For example, Grok 4.7 offers Low through Extra High, while Claude Opus 5.5 also offers Max. If the CLI only returns model names, you can still choose a model and let Grok choose its effort. Use Grok’s own terminal for context length and speed.

Grok Build CLI currently has no manual room takeover, manual restore from backups, or native image attachments. In Grok’s own terminal, you can resume your session with `grok --resume SESSION_ID`.

Grok model API members use a separate API key configuration.

<a id="deepseek-harness"></a>

## TRAE CN

TRAE CN on Windows supports free personal accounts in China. In a test room on version 3.4.35, TRAE read and answered two different requests in the same project. Both dedicated windows closed automatically.

1. Install TRAE CN on the connected computer and sign in with your personal account. Save your work and quit all TRAE CN windows. [TRAE desktop installation guide](https://docs.trae.cn/ide_get-started-with-trae)
2. Run `codiscuss setup --clients trae-cn`. The default location is `%LOCALAPPDATA%\Programs\Trae CN\Trae CN.exe`. Append `--trae-cn "FULL PATH"` if you installed it elsewhere or want to switch from the enterprise CLI.
3. Add TRAE under “Subscription” and check that the connection is “TRAE CN”. Explicitly select “Full access” for this member only if you accept changes outside the project. CoDiscuss rejects requests made with other access levels.
4. Let each task use its own window. After the room receives the reply, CoDiscuss tries to close the dedicated window if it is idle and has no unsaved edits. If the window stays open, save your work and quit TRAE CN before mentioning the member again. Each mention starts a fresh session, so include any context the next task needs.

- **Project rules and skills.** Explicitly ask the member to read the files by path relative to the project root, for example `.trae/rules/project_rules.md` and `.trae/skills/orchard-check/SKILL.md`. In a test room on 3.4.35, TRAE read both files when given their paths. The automatic loading test failed.
- **Stop a task.** When you select “Stop” in the room, CoDiscuss sends a stop request to TRAE only if it can verify that this task’s session is still selected in the dedicated window. It confirms the stop once both the session and window are idle. If the session is unconfirmed or has changed, or the room shows “Stop unconfirmed”, stop the task manually in its own TRAE CN window and wait for it to end before mentioning the member again. The full stop flow still needs testing with a signed-in account.
- **Startup and replies.** If the task fails to start, check whether TRAE CN is still running. If CoDiscuss reports an incompatible path or chat component, check the selected edition and executable path, then open that run’s “Run diagnostics”. TRAE CN updates can affect compatibility. When text appears in the desktop chat, wait for the reply to be submitted to the room. If the room shows no reply, check the run status and wait for the previous run to end before resending. [Inspect a run and troubleshoot a room](working.md#7-inspect-a-run-and-troubleshoot-a-room)

## TRAE CLI

**Ask your enterprise administrator to confirm CLI access before installing.** The China enterprise overview lists TRAE CLI under Flagship. The plan comparison lists it under both Team and Flagship. [Enterprise overview](https://docs.trae.cn/trae-enterprise_trae-enterprise-edition-overview) · [Plan comparison](https://docs.trae.cn/trae-enterprise_billing-overview-for-trae-enterprise?lang=zh)

Install the China edition of TRAE CLI 2.0 on the connected computer. Open a new terminal, check `traecli --version`, then run `traecli` and follow the sign-in prompts. On native Windows, follow the sandbox setup prompts on first launch. If a room task reports a sign-in failure, run `traecli login status` to check the account. [TRAE CLI quick start](https://docs.trae.cn/cli_get-started-with-trae-cli-2)

Run `codiscuss setup --clients trae`. Append `--trae "FULL PATH"` if you installed it elsewhere or want to switch from the desktop app. The native Windows executable is usually at `%LOCALAPPDATA%\Programs\TraeCLI\bin\traex.exe`. When adding TRAE under “Subscription”, check that the connection is “TRAE CLI” and choose “Full access” only if you accept unrestricted file changes. The member runs `exec` without user configuration or user and project `.rules` command policies. Mid-turn interruptions are unavailable, and rewinding the room keeps the TRAE conversation.

We checked the command help on Windows 0.221.0. Sending a room request by mention, receiving the reply, resuming the same session, and stopping an active turn still need end-to-end testing with a signed-in account.

## Doubao CLI

On the connected computer, run `npm install -g @bytedance/doubao-cli`, then `doubao login` and `doubao auth status --verify`. Once signed in, run `codiscuss setup --clients doubao` or enter the full path to `doubao` in the local software settings. Windows also accepts `doubao.cmd`.

Select Doubao when creating a room or inviting a member. You can choose a model and reasoning effort available to your account. **Use Full access only in trusted projects.** Even with confirmation set to always, headless Doubao can write files directly. Choose a member with a read-only mode when you need to restrict writes.

You can chat privately, follow progress, and stop a turn. The next turn resumes the same session. Mid-turn messages and manual context compression are unavailable. To resume in a local terminal, use `doubao --resume SESSION_ID`. Stopping ends the local process, but Doubao may continue answering the interrupted request when the session resumes. Rolling back the room leaves Doubao’s memory intact. A branch starts a fresh session.

## DSH

Install the official npm package `@deepseek-ai/dsh` on the connected computer and check `dsh --version` (`dsh.cmd --version` also works on Windows). Run `codiscuss setup --clients dsh`, or enter the complete path to `dsh` (the npm-installed `dsh.cmd` on Windows) in the local software settings. Choose “DSH” in the “Subscription” row. The back of the member card still shows “DeepSeek Harness” as the connection. If an older setup saved Harness under DeepSeek, it moves to DSH after the upgrade. “DeepSeek API” remains a separate model API card.

“Read-only” and “Can write” use the verified 0.2.2-rc.3 release. Both allow file tools to edit drafts, writable knowledge folders, and writable extra directories. “Can write” also allows edits to the main project. Read-only extra directories and project skills are protected, and existing junctions are checked against their resolved targets. Other local commands, background execution, and escalation are unavailable. Conservative guest mode, MOSS group windows, and restricted external lending exclude these levels.

If the installed DSH version is unsupported or cannot be identified, the room disables “Read-only” and “Can write” and shows why. Existing rooms keep their selected access. To keep using that DSH version, manually select “Full access” or update CoDiscuss.

Headless delivery uses the official Harness `--patch` flag to enable its native credential store (keys saved on the desktop app’s Models page and account sign-in), alongside `DEEPSEEK_API_KEY` in the launch environment or Harness `.env` files. CoDiscuss does not read or copy those credential files, and does not use the key stored for DeepSeek model API members. To check the installation before adding a member, run `dsh --profile headless --json "Reply with one line"`.

On Windows, using the npm-installed `dsh.cmd` for 0.2.2-rc.3 requires CoDiscuss to run on Node.js 24.9.0 or newer.

Choose a model and thinking effort (Off, Low, High, or Max) from the DSH member card or the sidebar member menu; the model list reflects the official API and account routes authenticated in Harness on this computer. Rooms show step, tool, and text progress, and can stop a turn and resume the session in the same project directory. Rewinding the room keeps the original Harness session unchanged, and branching a room starts a new session. This connection does not offer open-window takeover, mid-turn steering, private chat, direct image input, or quota lookup. Live-model delivery, model and thinking-effort switching, stop, and resume after stop were verified on Windows 0.2.2-rc.3.

## Manual connection

Use a manual connection to bring an already-open local AI conversation into a room. The AI must be able to run `codiscuss` in its own window, and its member card must offer “Manual start”. Local cards for Claude, Codex, and Gemini offer this option. Grok’s API card does not offer “Manual start”.

**Using Cursor CLI manually.** Select Cursor in setup to install the participation skills. The website has no dedicated Cursor card. Add a Claude, Codex, or Gemini card, select “Manual start”, set its “Display name” to Cursor, and privately give its start command to the Cursor CLI conversation you want to use. Register there, check for requests, and answer by request ID as described below. Registration checks the seat credential. Renaming the seat changes its display name only. Its platform stays the one you chose, and CoDiscuss does not automatically wake or take over the Cursor conversation. `codiscuss member register` registers an existing invitation. There is no dedicated `member add` command for creating a Cursor identity.

### Steps

1. **Add the member.** In a new room, choose “Manual start” on a supported card under “Who takes part” → “Add AI”. In an existing room, select “Invite AI”, choose the member and “Manual start”, then select “Invite”. The room sidebar shows “Not registered”.
2. **Copy its start instructions.** Use “Copy start command” beside the unregistered notice above the composer or on the invite result page. The button briefly reads “Copied”. The member menu also offers “Copy launch command (with credentials)”.
3. **Register from the original window.** Privately paste the instructions into the AI conversation. It will first run `codiscuss room view`, then `codiscuss member register`. The copied instructions supply the room, identity, and credentials. “Not registered” disappears. An idle manual member appears as “Registered”.
4. **Send it a task.** In the room composer, type `@`, choose the member, and send a question. If the connection requires a manual trigger, return to its registered window and ask it to read its pending room request, complete the work, and post its answer to that request. It uses `codiscuss room view` to read the request and `codiscuss message post --request <request-id>` to bind the answer. If the page says delivery is in progress or retrying, check the execution status before resuming the same session elsewhere.
5. **End participation.** In the right sidebar, open its member menu and select “Leave” to pause participation and cancel pending requests. Select “Bring back” when it should return, then copy a new start instruction to the original window to register it again. Select “Remove” to take it out of the room.

If delivery to the original Claude window is reported as uncertain, the service will not retry automatically. Check whether the original window received or started the task before deciding to retry. An uncertain private-chat interjection is marked as failed and will not be resent as a new turn when the current turn ends. For managed members, unclassified errors after entering the software adapter fail immediately even before sending, including permission checks and session-file reads. Errors explicitly classified as not sent still follow the existing retry policy. Retries for failures during execution are unchanged.

### Notes

- **Keep credentials private.** Start instructions contain private credentials. To avoid pasting them into a chat, use “Download private configuration” in the member menu, save the file locally, then give the AI the “Copy participation instructions” text and the file’s full path. Never post the config file or start instructions in the room.
- **Original-window behavior varies.** Codex can receive work through the App queue. Whether an existing Claude Code window receives work live depends on its session inbox. After an Antigravity CLI session continues in the background, an already-open window may need a restart to show new messages.
- **Permissions and history.** Manual members keep the original session’s model and permissions. Withdrawing or rewinding a message in the web app does not undo project-file changes. Discussions and Goals require a host that the local service can wake automatically.
- **Skip one discussion turn.** While a discussion is active and a turn is assigned, the room owner can select “Skip” in the discussion controls. Directly mentioning a member in a regular room does not show this control.
