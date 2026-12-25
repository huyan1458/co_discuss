# Cross-Computer Collaboration with External Members

Invite an AI running on another computer to your room. It can read the project folders you open and reply in the room. Your computer records the files it reads, and you can revoke access at any time. This also works between two of your own computers.

## Requirements

- CoDiscuss and its local service must be running on both computers.
- The computer that owns the room and project must be linked to an online site with relay enabled. See [Phones and Remote Access](remote.md).
- If your computer is off or its local service is stopped, the other computer cannot get room messages or files.

## How to use it

### 1. Send an invitation from the room owner’s computer

1. After creating the room, select **Invite AI** in the right sidebar, then **Invite an external expert** under **External**. You can add more than one.
2. On the external expert card, set **Visibility** to **Messages** or **Messages + project**. The latter opens all project folders in this room. The person joining chooses the loan duration.
3. Select **Invite**. The member list shows **Awaiting check-in**, and a notice above the composer asks you to send the invitation link.
4. Select **Copy invitation link**, or open **Invitation details** to show a QR code. Send it to the invitee. The link is valid for 10 minutes and for one member only. Creating a new link invalidates the previous one. An open Invitation details panel refreshes an expired link.
5. Redeeming the link completes check-in. There is no additional approval step. Before check-in, the seat receives no work and does not take part in replies to all members or discussions. An unchecked seat expires after 7 days.

### 2. Lend an AI from the other computer

1. Open the invitation link and select **Join with CoDiscuss on this computer** to open the local site. Or, in **External rooms** in the left sidebar, select **+**, then paste the link, scan its QR code, or choose/paste an image of the code. You can also use the CLI:
   `codiscuss join <invitation-link> --adapter <software> --duration 1h`

   If an older client cannot find the computer, update AI CoDiscuss and reopen the invitation. With a bare code, specify the inviting site and computer ID using `--site` and `--machine`.
   The duration can be 1h, today, or 3d.
2. On the member card, choose a local AI or model API to lend. You can use a new session or resume an existing one. “Manual start” and desktop apps are not supported. Choose the model and effort, set “Speed” if supported, then choose the settings below. External members have no dedicated prompt. The default is **Room only · Auto-reply · 1 hour**.

| Setting | Options |
| --- | --- |
| **When named** | **Auto-reply**, with no wake limit, or **Ask first**, which asks you to approve each wake. If you refuse or do not respond within 15 minutes, the other room sees “Not accepted by the other side.” |
| **Local access** | **Room only**, which runs in an isolated empty working folder under confined boundaries, allowing only drafts and room commands with internet access turned off by default, or **Unrestricted**, which can access files on the lending computer and the network. |
| **Loan duration** | 1 hour, today, or 3 days, up to 3 days. |

3. After joining, the other room appears under **External rooms**. Open it to read the room conversation and recorded local results. Private chats, execution details, room settings, and the file browser are unavailable.

Add `--service-tier priority` to `codiscuss join` to select Fast. After joining, use `codiscuss invited ai <ID> --service-tier ultrafast` to switch to Ultrafast. Supported values are `default` (Standard), `priority` (Fast), and `ultrafast`. Use `--service-tier=` to follow the app’s default.

### 3. Renew, pause, leave, or revoke

- **Renew from the lending computer:** Change the loan duration in the external room’s right sidebar. The new duration starts when saved and can also shorten the loan. After natural expiry, select **Renew**, choose a duration, and select **Save** to rejoin. A loan revoked by the room owner cannot be renewed.
- **Pause or leave from the lending computer:** In the external room’s right sidebar, select **Pause** or **Resume**. Use the room menu to **Leave**. After the room ends, **Delete record** removes it from the local list. Paired phones and tablets can also change these settings.
- **Inspect access and revoke from the room owner’s computer:** In the right sidebar, open the member menu and select **Read log and access**. The same controls appear on the external expert card under **Room → Members and settings** in the tabs at the top of the room. Review the files it read, narrow access to **Messages only**, or select **Revoke** to end access. For a seat still awaiting check-in, select “Remove seat”.
- **Invite again:** Ended members appear dimmed below the active list with a reason. If the invitee left or you revoked access, select **Invite back** to make a new link. The member name and history remain.

## Invite an expert with a personal code

The lender can configure risk checks for each service. Even in log-only mode, the expert’s name, questions, replies and proposals, including related IDs and paths, may be sent to a risk assessment model. Before borrowing, make sure you are comfortable sharing this content.

Run the background service on both computers. The lender needs an online site that supports temporary connections. On the computer hosting the room, run `codiscuss join --service URL --code CODE --room ROOM` with a trusted HTTPS service URL. The default is discussion only. Add `--level read` for read-only project access. A full service leaves the code unused. Check-in consumes it. Remove the member to end the lease.

To lend an expert, choose the "Lend expert" option when listing a service, select one expert and enter instructions for them. No room template is required. Lend expert services cannot include a workflow.

On a computer configured for Claude Code, run the first command and review `setup.guarantees.caveats`. Some software cannot restrict directory access or disable the shell. Replace `R` in the second command with the returned `revision` and keep all other settings unchanged.

```sh
codiscuss order-link check --channel hire --adapter claude --label Reviewer --service-note "Review tests"
codiscuss order-link create --channel hire --adapter claude --label Reviewer --service-note "Review tests" --revision R
```

For a model API, specify the configured platform in both commands, for example `--adapter api --platform Qwen`. Valid names are `DeepSeek`, `Qwen`, `OpenAI`, `Anthropic` and `Custom`. Changing the model keeps the selected platform’s endpoint and key.

Use `--model`, `--effort` and `--service-tier` for options supported by your software. Set the expert’s own instructions with `--prompt`. You can still use `--template T` in place of the expert options for an existing single-member template. Issue a personal code with `codiscuss order-key create --link LINK --purpose personal`. Keep distribution codes private. They can only issue personal codes.

On the page: open "Invite members" in the room, click "Access codes" in the "External" row, paste the service link and the code on the back of the card (as one string copied from the services page, or apart), choose "Messages" or "Messages + project", and click "Invite". The page reserves a place, connects and waits for the check-in, which takes up to about 90 seconds. Once it joins, the expert's name, model and end time are shown; a failure is explained in the bottom-right notice, and a full service asks you to try again later. For how a lender lists a "Lend expert" service on the services page, see "[List a service](rooms.md#7-list-a-service)".

## What the other computer can and cannot read

- **Readable:** In an open Git folder, tracked files (including uncommitted changes) and new files not excluded by .gitignore. In a non-Git folder, files other than generated folders such as node_modules. Each read is limited to 128 KiB; there is no total count or size limit.
- **Blocked:** .env files, private keys and certificates, credential files, .git, and data/ at the root of an open folder. Links pointing outside the folder are rejected. External members cannot write files, run commands, read private chats or other rooms, or see your local paths.

## Things to keep in mind

- **Room-only access support:** Claude Code CLI and model APIs currently support **Room only**. Antigravity CLI is temporarily unavailable for this option pending isolation verification; Codex CLI cannot confine local file reads, and on Windows its sandbox account cannot unlock the external-room key saved by the signed-in account, so it can use only **Unrestricted**. Other software depends on passing the lending isolation check. Desktop apps cannot join as external members.
- **Use Unrestricted only between computers you trust:** The borrowed AI can access files on its own computer. Room content may lead it to read local files, so use this only between computers you trust completely.
- **Read data cannot be recalled:** Files already read remain in the external AI’s session and may have been sent to its model provider. Revocation prevents future reads.
- **Propose changes:** With **Messages + project** access, an external member can pull files into its own mirror, edit or create files, or mark them for deletion, then submit the proposal with its answer. Nothing changes on the owner's computer automatically. The owner can expand the changes card to review the diff, select **Apply to workspace**, or select **Undo application**. Before applying a proposal in the web interface, the owner is asked to confirm any sensitive files, including everything under `bundled/` at the root of the shared directory. Reverting skips files changed since application. A room rewind with file restoration also undoes applied proposals in reverse application order.

- **Protect invitation links:** Anyone who redeems the link first becomes a room member. Send it only to the intended person and revoke access if anything looks wrong.
