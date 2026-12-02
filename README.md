# agent-storm notes plugin

A **Notes** tab for Agent Storm threads: a plain-text scratch pad you can keep open beside a chat.

-   Open it from a pane group's new-tab menu (**Notes**). Each tab is its own note, tied to the folder (and Build-thread scope) it was opened in.
-   Close a note's tab and it stays saved. **Closed notes (N)** in any note's status bar lists that thread's closed notes: open one to recover it, or delete it for good.
-   **Delete** in the status bar deletes the note for good and closes its tab.
-   Notes follow their tabs: archiving a thread keeps them, and they come back with it. When their folder is gone, such as a deleted worktree, they move to the `trash` folder below, like the app drops that folder's tabs. So do notes whose text you cleared. The trash empties itself after 30 days.
-   The editor is CodeMirror with light markdown highlighting. Tab inserts a tab character, Ctrl/Cmd+S saves right away, and Ctrl/Cmd+F searches.

## Touch key bar

On phones and tablets, a bar of keys sits under each note, like the terminal's: paste, the arrows, and Tab, plus undo and redo, or in vim mode **esc**, a sticky **ctrl** that applies to the next letter you type (`<C-d>`, `<C-u>`, `<C-r>`, `<C-a>`, …), and **:** for the command line. Taps never take focus from the note, so the keyboard stays up. **Touch key bar** in Settings → Plugins → Notes shows it on phones and tablets (the default), always, or never.

## Vim

Settings → Plugins → Notes has **Vim keybindings** (off by default, from `@replit/codemirror-vim`), **Vimrc file** (default `~/.vimrc`), and **Wrap lines**.

-   `:w` saves, `:q` closes the tab (the note stays saved), and `:wq` / `:x` do both.
-   The vimrc's `set` lines, map commands (`map`, `nnoremap`, `vnoremap`, `xnoremap`, `inoremap`, …), and `let mapleader` apply. The status bar says how many lines were skipped, and its tooltip lists them: plugins, colors, autocommands, and terminal-only options.
-   Options the editor supports: `number`, `relativenumber`, `cursorline`, `list`, `wrap`, `tabstop`, `shiftwidth`, `expandtab`, `scrolloff`, `showmatch`, and `clipboard=unnamed(plus)`, which copies every yank and delete to the system clipboard. `:set` takes several at once, `!` toggles, and `?` shows a value.
-   Mappings that run ex commands (`nnoremap <Esc> :nohlsearch<CR>`) work, and so does `:m`, so `vnoremap J :m '>+1<CR>gv=gv` moves lines.
-   The vimrc is read again at most every 30 seconds while a note is open. A changed vimrc replaces the old one's mappings and `:set` changes.
-   Keys the browser keeps for itself, such as Ctrl+W, Ctrl+N, and Ctrl+T, never reach vim.

## How it survives a crash

1. Every keystroke is copied right away into the browser's `localStorage`.
2. Once typing pauses (~0.4s), the note is written to disk: to a temp file first, flushed, then renamed over the real file, so a file is never left half-written.
3. When a note opens and the browser copy is newer than the disk copy, the browser copy wins and gets saved. That covers a crash between steps 1 and 2.

Notes live in `~/.agent-storm/plugin-data/notes/notes/<hash>.md`. Line one is JSON (folder, scope, note id, save time). Everything after it is your text, unchanged, so `cat` or `grep` work on it even if Agent Storm won't start.

## Install

Needs Agent Storm 0.10.0 or newer and Node 22 or newer.

```sh
npx agent-storm-notes-plugin
```

That copies the prebuilt plugin into `~/.agent-storm/plugins/notes`, or into the folder of the instance that `AGENT_STORM_DATA_DIR` or `AGENT_STORM_INSTANCE` picks. Then, in Agent Storm, open **Settings → Plugins** and approve **Notes**, and open a **Notes** tab from a thread's new-tab menu.

To update, run `npx agent-storm-notes-plugin@latest`, then approve the new version in **Settings → Plugins**.

To uninstall, run `npx agent-storm-notes-plugin uninstall`. Your notes stay in `~/.agent-storm/plugin-data/notes/` until you delete that folder.

## Develop

```sh
git clone https://github.com/bdemann/agent-storm-notes-plugin.git
cd agent-storm-notes-plugin
npm install
npm run build
ln -s "$PWD/dist" ~/.agent-storm/plugins/notes
```

Agent Storm restarts the plugin whenever `dist/` changes, so rebuild with `npm run build` and approve the new code in **Settings → Plugins**. With the link in place, `npx agent-storm-notes-plugin` won't replace it unless you pass `--force`.

`element-vir`, `vira`, `@agent-storm/common`, and `@agent-storm/core/frontend` aren't bundled: Agent Storm hands them to plugins at runtime. Everything else, CodeMirror and the vim mode included, is bundled into `dist/`.
