# orukai

[日本語](README.md) | English

An [Orca](https://github.com/stablyai/orca) plugin that keeps you from missing the agents waiting for your reply.

When you run several coding agents such as Claude in parallel in Orca, orukai makes sure you notice the sessions that are waiting for you. Installing it adds a panel named “orukai” to Orca's right sidebar.

| English | Japanese |
|---|---|
| <img src="docs/screenshot.en.png" alt="The orukai panel in English. A “New request” form at the top, and below it the sessions grouped into “Needs reply”, “Working”, “Bookmarks” and “Idle”" width="340"> | <img src="docs/screenshot.png" alt="The orukai panel in Japanese, with the same layout" width="340"> |

## Supported agents

| Agent | Status |
|---|---|
| Claude Code | Supported |
| Codex | Supported |

Other agents can be listed by adding an adapter ([docs/development.md](docs/development.md), in Japanese).

## About the name

`orukai` comes from the Japanese phrase “Oru kai?”, which means “Is anyone there?”. It asks Orca whether any agent is waiting for your reply.

## The problem

When you run an agent in each workspace, these things happen.

- You do not notice an agent that has stopped on a question. It asks “Is it OK to push?” and then waits for hours.
- To find out which ones have finished, you open the workspaces one by one. Orca keeps showing “working” after the reply is complete if a background command is still running.
- You search for the tab a session was in. The more sessions you have, the longer it takes to find the one you want.
- Every new request means opening a workspace and starting an agent by hand.

## How orukai helps

The right sidebar lists the agent sessions from all your workspaces, grouped by what you need to do next. Click a row to jump to that session's tab.

In the “New request” form above the list, pick a place (an existing workspace or a new worktree) and an agent (Claude Code or Codex), write what you want, and orukai starts the agent and sends that first prompt. Pressing Cmd+Enter (Ctrl+Enter off macOS) in the request field does the same as the button. The agents offered are those Orca has detected it can start on this machine (agents turned off in Orca's settings are not offered). If Orca can't be asked, if none are detected, or if there is a place outside this Mac (such as an SSH host), all agents are offered. The screen stays where it is, so you can make the next request right away. The new session appears under “Working”.

| Group | Sessions in it | What you do |
|---|---|---|
| Needs reply | The agent ended its reply with a question or a request, or it is stopped on a confirmation such as a tool permission. The sentence you are being asked is shown | Reply |
| Working | The agent is still writing its reply | Wait |
| Bookmarks | Sessions you bookmarked. They stay in the order you added them, whatever their status. The icon on the left shows the current status. The group is hidden when no listed session is bookmarked | Open the sessions you keep coming back to |
| Idle | The agent finished its reply and is not asking anything (stopped within the last day). Collapsible | Ask for the next thing, or close it |
| Idle (over 1 day) | Idle sessions that stopped more than a day ago. Collapsed by default | Close it if you no longer need it |

You can bookmark the sessions you keep coming back to. Click a row and a star appears at its right end, to the left of the pencil. Press the star to add the session to “Bookmarks”, and press it again to remove it. A bookmarked session stays under “Bookmarks” when its status changes. It is not listed under “Working” or “Idle”, but when it needs a reply it appears under both “Needs reply” and “Bookmarks”, so you don't miss it.

A bookmark belongs to a tab. In a split tab, it belongs to a single pane. Bookmarks are kept when you restart Orca and when you start a new conversation in the same terminal. If you resume the same conversation in another tab, the bookmark follows it as long as orukai can tell it is the same session. “Bookmarks” lists only sessions in tabs that are open now. Sessions without a terminal show no star and can't be bookmarked.

You can rename a session right in the list. Click a row and a pencil appears at its right end. Press the pencil, type a name, and press Enter to save. Both the title in the list and the tab name in Orca change. Only the row you clicked last has the pencil, so no row has one right after you open the panel. In a split tab, only that session's title changes and the tab name stays the same. Save an empty name to clear the name you gave. Sessions without a terminal and those that have a task name can't be renamed, so clicking them shows no pencil.

When any session needs a reply, a bell icon and “Needs reply N” appear at the left end of Orca's status bar, so you notice even with the right sidebar closed. Click it to open this panel. With none, it shows “Needs reply 0” in gray.

The panel is in Japanese when Orca's display language is Japanese, and in English otherwise.

The list is refreshed when an agent's status changes and when a tab is opened or closed. While the panel is visible, it is also refreshed every 30 seconds. Only the sessions in your own Orca are listed. You never see anyone else's.

## Install

```sh
orca plugin install shimabox/orukai
```

1. The first run stops with `approval_required` and prints what the plugin will be allowed to do, along with a command that ends in `--approve <fingerprint>`. Check the list, then run that command.
2. Open “orukai” in Orca's right sidebar.

The plugin asks for these five permissions.

| Permission | Used for |
|---|---|
| Run its own code on this Mac | Collecting sessions and reading transcripts |
| Read workspaces and the status of the agents in them (`workspace:read`, `agent:read`) | Building the list |
| Open workspaces and focus terminals (`workspace:write`) | Jumping to a tab when you click a row |
| Start agents (`agent:launch`) | Starting an agent from “New request” |
| Create workspaces, that is, new branches and worktrees (`workspace:create`) | Choosing a new worktree in “New request” |

The first permission (`trusted-worker`) is shown as “Full access” in [Orca's plugin directory](https://orca.dev/plugins/shimabox/orukai). With it, the plugin's code can do anything your user account can do on this Mac. It is not limited to actions inside Orca. orukai needs this permission to read transcripts. Orca's plugin API does not provide the content of a conversation, so the only way to tell whether a reply ends with a question is for the plugin to read the transcript files.

The plugin's code does only the following.

- Files: it reads the transcripts listed in the table under [How it tells sessions apart](#how-it-tells-sessions-apart), and writes nothing.
- Commands: it runs only `orca`, to check which agents can be started, to open the panel, and to rename a session.
- Network: it makes no network requests, and it has no npm dependencies.

All of the code is in `src/` and runs as it is, with no build step.

## Update

```sh
orca plugin update <plugin-key>
```

The plugin key is `shimabox.orukai` (`orca plugin list` shows it too). When a new version asks for more permissions, the update stops the same way as the first install and prints the permissions with a command that ends in `--approve <fingerprint>`. Check the list, then run that command.

## Uninstall

```sh
orca plugin uninstall <plugin-key>
```

To stop it temporarily, use `orca plugin disable <plugin-key>`, and `orca plugin enable <plugin-key>` to bring it back. A copy loaded from a local folder for development (its plugin key starts with `local.`) is removed with `orca plugin dev unload <folder>`.

## How it tells sessions apart

In addition to the status Orca reports, orukai reads the end of each agent's transcript. It only reads local files and sends nothing anywhere.

| Agent | Where the transcript is |
|---|---|
| Claude Code | Under `~/.claude/projects/`, or under `CLAUDE_CONFIG_DIR` if it is set |
| Codex | Under `~/.codex/sessions/`, or under `CODEX_HOME` if it is set |

It reads two things from the transcript.

- Whether the reply is complete. Orca keeps showing “working” after the reply is complete if a background command is still running.
- Whether the last reply ends with a question or a request. If its last three lines contain wording such as “?”, “let me know” or “please confirm”, the session goes under “Needs reply”. This is judged from wording, so it can be wrong.

When a transcript cannot be read (not found, compressed, and so on), the session stays in the list and is grouped by the status Orca reports alone. Whether it ends with a question is not checked.

## Development

The detailed rules for telling sessions apart, how to work on the plugin, and how to add support for another agent are described in [docs/development.md](docs/development.md) (in Japanese).

## License

[MIT](LICENSE)
