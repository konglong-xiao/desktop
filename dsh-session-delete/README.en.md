# dsh-session-delete

A DSH (DeepSeek Harness) plugin: **delete a conversation**, or **drag it to another workspace**.

![Delete or move a conversation](docs/preview.svg)

## Features

### Delete a conversation

Every conversation row in the sidebar gets a delete button. Clicking it first shows the impact — how many files and how much data will be removed — and only then acts.

- Permanently deletes the session log directory and its projection cache — **not recoverable** (this is not archiving)
- If the conversation is running, the current turn is cancelled and awaited before touching the disk

### Drag a conversation to another workspace

Drag a conversation row onto another workspace's group and it moves there.

- A move is a transaction: the log directory, the conversation's recorded working directory, and its projection cache are updated together; any failure rolls back
- If the target workspace already holds a conversation with the same id, the move is refused — it never overwrites
- Only cross-workspace drags are handled; reordering within a group stays with the sidebar

**The conversation keeps working after the move.** Some conversations (`desk-*` task sessions) use a model adapter that only exists while the task is running, so after a DSH restart they fail with `no adapter registered for provider ...`. The plugin records the conversation's job path before the move, then re-mounts the provider from the job's account binding four seconds after DSH starts (up to 3 attempts, 8 seconds apart). You can also trigger it by hand with `POST /plugins/dsh-session-delete/remount`. Without this, a task conversation moved to another workspace would no longer be usable.

## Install

**Local directory**: in DSH, open **Plugins**, choose **Add plugin**, and enter this repository's absolute path.

**npm** (once published):

```bash
dsh plugin --profile desktop add @konglong-xiao/dsh-session-delete
```

**Git URL**: enter the repository URL in the same field.

After installing, confirm it is enabled in **Plugins**. After changing the code locally, enable that plugin's row once more and DSH reloads it at the next recomposition — no restart needed.

## Compatibility

Requires DSH `^0.3.0-rc.1` (`engines.dsh` in `package.json`, checked at install time).

## Security

- Routes live under `/plugins/dsh-session-delete/`, registered with `auth: 'required'` so DSH host admission applies, plus a loopback address restriction
- `sessionId` must match `/^[A-Za-z0-9._-]+$/`
- The plugin makes no network requests and collects no data

## Development

| File | Role |
|---|---|
| `index.js` | Host side: routes, delete, move, remount |
| `client.js` | Browser side: button, dialog, drag and drop |
| `cordis.patch.yml` | Composes both halves into DSH |

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for internals.

## License

[MIT](LICENSE)
