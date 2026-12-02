import {
    closeTab,
    createPluginApiClient,
    definePlugin,
    definePluginSettings,
    PaneMounting,
    PluginSettingKind,
    type AppContext,
    type PaneDefinition,
    type PaneGroupExtension,
    type PaneGroupView,
    type PaneRenderParams,
} from '@agent-storm/core/frontend';
import {defaultKeymap, history, historyKeymap, indentLess} from '@codemirror/commands';
import {markdown} from '@codemirror/lang-markdown';
import {HighlightStyle, syntaxHighlighting} from '@codemirror/language';
import {highlightSelectionMatches, search, searchKeymap} from '@codemirror/search';
import {Annotation, Compartment, EditorState, Prec, Transaction} from '@codemirror/state';
import {drawSelection, EditorView, keymap, placeholder} from '@codemirror/view';
import {tags} from '@lezer/highlight';
import {css, defineElement, html, listen, nothing, Observable, onDomCreated} from 'element-vir';
import {defineShape} from 'object-shape-tester';
import {createSizedIcon, LucideNotebookPenIcon} from 'vira';
import {
    notesApi,
    notesPluginId,
    type NoteChange,
    type NoteKey,
    type NoteSummary,
} from './notes-api.js';
import {
    applyVimrc,
    clearVimrc,
    createDisplayExtension,
    createVimExtension,
    insertTabOrSpaces,
    listenToVimConfig,
    readVimMessage,
    readVimrcReport,
    registerEditorActions,
    resolveDisplayOptions,
    type DisplayOptions,
} from './vim-config.js';
import {
    KeyBarMode,
    pasteFromClipboard,
    pressCtrlKey,
    pressKey,
    VirNotesKeyBar,
    type KeyBarAction,
} from './key-bar.js';

const notesClient = createPluginApiClient(notesApi);

/** Tells this window's own change events apart from other windows'. */
const windowWriterId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/** How long typing pauses before the note is written to disk. */
const saveDelayMs = 400;
/** How long to wait before trying a failed save or read again. */
const retryDelayMs = 4000;

const backupPrefix = 'agent-storm-notes:';
const defaultVimrcPath = '~/.vimrc';

const notesIcon = createSizedIcon(LucideNotebookPenIcon, 14);

const notesSettings = definePluginSettings({
    isVimEnabled: {
        kind: PluginSettingKind.Boolean,
        label: 'Vim keybindings',
        description:
            'Edit notes with vim keys: modes, motions, text objects, registers, and macros. :w saves, :q closes the tab, :wq does both.',
        default: false,
    },
    vimrcPath: {
        kind: PluginSettingKind.String,
        label: 'Vimrc file',
        description:
            "Applied in vim mode: its set options, map commands, and mapleader. Lines that can't work in a browser editor, like plugins and colors, are skipped and listed in the note's status bar. Empty for none.",
        default: defaultVimrcPath,
    },
    keyBar: {
        kind: PluginSettingKind.Select,
        label: 'Touch key bar',
        description:
            'Keys under a note for touch screens: paste, arrows, and Tab, plus Esc, Ctrl, and : in vim mode, or undo and redo without it.',
        options: [
            {value: KeyBarMode.Mobile, label: 'On phones and tablets'},
            {value: KeyBarMode.Always, label: 'Always'},
            {value: KeyBarMode.Never, label: 'Never'},
        ],
        default: KeyBarMode.Mobile,
    },
    isWrapped: {
        kind: PluginSettingKind.Boolean,
        label: 'Wrap lines',
        description: "Wrap long lines instead of scrolling sideways. In vim mode, the vimrc's set wrap or set nowrap wins.",
        default: true,
    },
});

/** What `readPluginSettings` needs, without the plugin definition this file ends with. */
const notesSettingsOwner = {
    id: notesPluginId,
    settings: notesSettings,
};

/**
 * A tab's note. Empty for a new note's tab, which then uses its tab id, so each new tab gets a note
 * of its own. Set when a closed note is reopened.
 */
const notesTabStateShape = defineShape({
    noteId: '',
});

type LocalBackup = Readonly<{
    text: string;
    updatedAt: number;
}>;

function backupKey({folder, scope, noteId}: Readonly<NoteKey>) {
    return backupPrefix + JSON.stringify([folder, scope, noteId]);
}

/**
 * Every keystroke lands here synchronously, so a crash before the disk write still keeps the text.
 * It's removed once the disk copy catches up.
 */
function readBackup(key: Readonly<NoteKey>): LocalBackup | undefined {
    try {
        const parsed: unknown = JSON.parse(localStorage.getItem(backupKey(key)) || 'null');
        if (
            parsed &&
            typeof parsed === 'object' &&
            'text' in parsed &&
            'updatedAt' in parsed &&
            typeof parsed.text === 'string' &&
            typeof parsed.updatedAt === 'number'
        ) {
            return {text: parsed.text, updatedAt: parsed.updatedAt};
        }
    } catch {
        /** A corrupt backup is no backup. */
    }
    return undefined;
}

function writeBackup(key: Readonly<NoteKey>, backup: LocalBackup) {
    try {
        localStorage.setItem(backupKey(key), JSON.stringify(backup));
    } catch {
        /** Storage full or blocked: the disk save still runs. */
    }
}

function removeBackup(key: Readonly<NoteKey>) {
    localStorage.removeItem(backupKey(key));
}

function isSameNote(a: Readonly<NoteKey>, b: Readonly<NoteKey>) {
    return a.folder === b.folder && a.scope === b.scope && a.noteId === b.noteId;
}

async function deleteNote(key: Readonly<NoteKey>) {
    await notesClient.call('deleteNote', {
        folder: key.folder,
        scope: key.scope,
        noteId: key.noteId,
    });
    removeBackup(key);
}

enum SaveStatus {
    Loading = 'loading',
    Saved = 'saved',
    Unsaved = 'unsaved',
    Saving = 'saving',
    Failed = 'failed',
}

type EditorReport = Readonly<{
    status: SaveStatus;
    savedAt: number;
    error: string;
}>;

/** Marks text the editor put in itself, such as a load, so it isn't saved back as an edit. */
const externalChange = Annotation.define<boolean>();

const editableCompartment = new Compartment();
const vimCompartment = new Compartment();
const displayCompartment = new Compartment();

function createEditableExtension(isEditable: boolean) {
    return [
        EditorView.editable.of(isEditable),
        EditorState.readOnly.of(!isEditable),
    ];
}

/** Loads, autosaves, and syncs one note's editor. */
class NoteEditor {
    private view: EditorView | undefined;
    private isLoaded = false;
    private isDisposed = false;
    /** Time of the newest edit in the editor. */
    private localUpdatedAt = 0;
    /** Time of the newest edit on disk. */
    private savedUpdatedAt = 0;
    /** The note's newest text, kept even before the editor exists. */
    private text = '';
    private saveTimer: ReturnType<typeof setTimeout> | undefined;
    private retryTimer: ReturnType<typeof setTimeout> | undefined;
    private saving: Promise<void> | undefined;
    private readonly removeListeners: ReadonlyArray<() => void>;

    constructor(
        readonly key: Readonly<NoteKey>,
        private readonly report: (report: EditorReport) => void,
    ) {
        this.removeListeners = [
            notesClient.listen('noteChanged', (change) => {
                this.applyRemoteChange(change);
            }),
            notesClient.listen('noteDeleted', (deleted) => {
                if (!this.isDisposed && isSameNote(deleted, this.key)) {
                    /** Deleted elsewhere, such as from settings: start over as an empty note. */
                    clearTimeout(this.saveTimer);
                    removeBackup(this.key);
                    this.savedUpdatedAt = 0;
                    this.localUpdatedAt = 0;
                    this.replaceText('');
                    this.reportStatus(SaveStatus.Saved);
                }
            }),
        ];
        void this.load();
    }

    attach(view: EditorView) {
        this.view = view;
        if (this.isLoaded) {
            this.replaceText(this.text);
        }
    }

    /** Shows `text` without counting it as an edit, and unlocks the editor once loaded. */
    private replaceText(text: string) {
        this.text = text;
        const view = this.view;
        if (!view) {
            return;
        }
        const current = view.state.doc.toString();
        const {anchor, head} = view.state.selection.main;
        const isChanged = current !== text;
        view.dispatch({
            changes: isChanged
                ? {
                      from: 0,
                      to: current.length,
                      insert: text,
                  }
                : undefined,
            selection: isChanged
                ? {
                      anchor: Math.min(anchor, text.length),
                      head: Math.min(head, text.length),
                  }
                : undefined,
            effects: this.isLoaded
                ? editableCompartment.reconfigure(createEditableExtension(true))
                : undefined,
            annotations: [
                externalChange.of(true),
                Transaction.addToHistory.of(false),
            ],
        });
    }

    private reportStatus(status: SaveStatus, error = '') {
        if (!this.isDisposed) {
            this.report({status, savedAt: this.savedUpdatedAt, error});
        }
    }

    private async load() {
        clearTimeout(this.retryTimer);
        const backup = readBackup(this.key);
        let saved: Readonly<{text: string; updatedAt: number}> | undefined;
        try {
            saved = await notesClient.call('readNote', this.key);
        } catch (error) {
            if (!backup) {
                /** Editing now could overwrite the disk copy with an empty note, so wait. */
                this.reportStatus(SaveStatus.Loading, `Couldn't read the note: ${String(error)}`);
                this.retryTimer = setTimeout(() => void this.load(), retryDelayMs);
                return;
            }
        }
        if (this.isDisposed) {
            return;
        }
        this.isLoaded = true;
        if (backup && (!saved || backup.updatedAt > saved.updatedAt)) {
            /** The browser has edits the disk never got, such as from before a crash. */
            this.savedUpdatedAt = saved?.updatedAt || 0;
            this.localUpdatedAt = backup.updatedAt;
            this.replaceText(backup.text);
            this.reportStatus(SaveStatus.Unsaved);
            void this.save();
        } else {
            this.savedUpdatedAt = saved?.updatedAt || 0;
            this.localUpdatedAt = this.savedUpdatedAt;
            removeBackup(this.key);
            this.replaceText(saved?.text || '');
            this.reportStatus(SaveStatus.Saved);
        }
    }

    /** Called with each edit the user makes. */
    handleEdit(text: string) {
        if (!this.isLoaded || this.isDisposed) {
            return;
        }
        this.localUpdatedAt = Math.max(Date.now(), this.localUpdatedAt + 1);
        this.text = text;
        writeBackup(this.key, {
            text,
            updatedAt: this.localUpdatedAt,
        });
        this.reportStatus(SaveStatus.Unsaved);
        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => void this.save(), saveDelayMs);
    }

    /** Writes the newest edit to disk, after any write already in flight. */
    async save(): Promise<void> {
        clearTimeout(this.saveTimer);
        clearTimeout(this.retryTimer);
        if (this.saving) {
            await this.saving;
            return this.save();
        }
        if (!this.isLoaded || this.localUpdatedAt <= this.savedUpdatedAt) {
            return;
        }
        const text = this.text;
        const updatedAt = this.localUpdatedAt;
        this.reportStatus(SaveStatus.Saving);
        this.saving = (async () => {
            try {
                const result = await notesClient.call('writeNote', {
                    ...this.key,
                    text,
                    updatedAt,
                    writerId: windowWriterId,
                });
                if (result.updatedAt > updatedAt) {
                    /** Another window saved a newer copy, which wins. */
                    if (this.localUpdatedAt === updatedAt && !this.isDisposed) {
                        await this.load();
                    }
                    return;
                }
                this.savedUpdatedAt = Math.max(this.savedUpdatedAt, updatedAt);
                if (this.savedUpdatedAt >= this.localUpdatedAt) {
                    removeBackup(this.key);
                    this.reportStatus(SaveStatus.Saved);
                } else {
                    this.reportStatus(SaveStatus.Unsaved);
                }
            } catch (error) {
                this.reportStatus(
                    SaveStatus.Failed,
                    `Not saved to disk yet, but kept in this browser: ${String(error)}`,
                );
                if (!this.isDisposed) {
                    this.retryTimer = setTimeout(() => void this.save(), retryDelayMs);
                }
            }
        })();
        try {
            await this.saving;
        } finally {
            this.saving = undefined;
        }
    }

    private applyRemoteChange(change: Readonly<NoteChange>) {
        if (
            !this.isLoaded ||
            this.isDisposed ||
            change.writerId === windowWriterId ||
            !isSameNote(change, this.key) ||
            change.updatedAt <= this.savedUpdatedAt ||
            /** Unsaved edits here: their save is dropped as stale, then this reloads. */
            this.localUpdatedAt > this.savedUpdatedAt
        ) {
            return;
        }
        this.savedUpdatedAt = change.updatedAt;
        this.localUpdatedAt = change.updatedAt;
        this.replaceText(change.text);
        this.reportStatus(SaveStatus.Saved);
    }

    private stop() {
        this.isDisposed = true;
        clearTimeout(this.saveTimer);
        clearTimeout(this.retryTimer);
        this.removeListeners.forEach((remove) => remove());
    }

    /** Stops after a last save. The backup already holds anything unsaved, so it's best effort. */
    dispose() {
        if (!this.isDisposed) {
            void this.save();
            this.stop();
        }
    }

    /** Stops without saving, for a note that's being deleted. */
    discard() {
        this.stop();
        removeBackup(this.key);
    }
}

const monospaceFonts = "'MesloLGS NF', Menlo, ui-monospace, monospace";

/** Follows the app's own text color, so it suits both light and dark themes. */
const notesTheme = EditorView.theme({
    '&': {
        height: '100%',
        backgroundColor: 'transparent',
        color: 'inherit',
        fontSize: '13px',
    },
    '&.cm-focused': {
        outline: 'none',
    },
    '.cm-scroller': {
        fontFamily: monospaceFonts,
        lineHeight: '1.45',
    },
    '.cm-content': {
        padding: '8px 0',
        caretColor: 'currentColor',
    },
    '.cm-gutters': {
        backgroundColor: 'transparent',
        color: 'inherit',
        border: 'none',
        opacity: '0.45',
    },
    '.cm-lineNumbers .cm-gutterElement': {
        padding: '0 4px 0 10px',
    },
    '.cm-highlightSpace': {
        backgroundImage: 'radial-gradient(circle at 50% 55%, currentColor 10%, transparent 11%)',
        opacity: '0.5',
    },
    '.cm-trailingSpace': {
        backgroundColor: 'color-mix(in srgb, #f85149 25%, transparent)',
    },
    '&.cm-focused .cm-matchingBracket': {
        backgroundColor: 'color-mix(in srgb, #3b82f6 30%, transparent)',
    },
    '.cm-line': {
        padding: '0 12px',
    },
    '.cm-cursor, .cm-dropCursor': {
        borderLeftColor: 'currentColor',
    },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground':
        {
            backgroundColor: 'color-mix(in srgb, #3b82f6 35%, transparent)',
        },
    '.cm-activeLine': {
        backgroundColor: 'color-mix(in srgb, currentColor 5%, transparent)',
    },
    '.cm-selectionMatch': {
        backgroundColor: 'color-mix(in srgb, #3b82f6 18%, transparent)',
    },
    '.cm-placeholder': {
        color: 'inherit',
        opacity: '0.45',
    },
    '.cm-fat-cursor': {
        background: 'color-mix(in srgb, currentColor 55%, transparent) !important',
        color: 'inherit !important',
    },
    '&:not(.cm-focused) .cm-fat-cursor': {
        background: 'none !important',
        outline: '1px solid color-mix(in srgb, currentColor 55%, transparent) !important',
    },
    '.cm-panels': {
        backgroundColor: 'transparent',
        color: 'inherit',
    },
    '.cm-panels-bottom': {
        borderTop: '1px solid color-mix(in srgb, currentColor 15%, transparent)',
    },
    '.cm-panel input, .cm-panel button, .cm-vim-panel input': {
        color: 'inherit',
        fontFamily: monospaceFonts,
    },
    '.cm-vim-panel': {
        padding: '1px 10px',
        fontFamily: monospaceFonts,
        fontSize: '12px',
    },
    '.cm-searchMatch': {
        backgroundColor: 'color-mix(in srgb, #eab308 30%, transparent)',
    },
    '.cm-searchMatch-selected': {
        backgroundColor: 'color-mix(in srgb, #eab308 55%, transparent)',
    },
});

/** Light markdown styling that only uses weight, style, and opacity, so it suits any theme. */
const notesHighlight = HighlightStyle.define([
    {tag: tags.heading, fontWeight: 'bold'},
    {tag: tags.strong, fontWeight: 'bold'},
    {tag: tags.emphasis, fontStyle: 'italic'},
    {tag: tags.strikethrough, textDecoration: 'line-through'},
    {tag: tags.link, textDecoration: 'underline'},
    {tag: tags.url, opacity: '0.7'},
    {tag: tags.quote, fontStyle: 'italic', opacity: '0.85'},
    {tag: tags.monospace, opacity: '0.85'},
    {tag: [tags.processingInstruction, tags.meta, tags.contentSeparator], opacity: '0.5'},
]);

type EditorSettings = Readonly<{
    isVimEnabled: boolean;
    isWrapped: boolean;
    vimrcPath: string;
    keyBar: string;
}>;

/** How often an open note reads the vimrc again, so edits to it show up without a reload. */
const vimrcMaxAgeMs = 30_000;

/** The vimrc as last read, shared by every note in the window like vim's own mappings. */
const vimrcCache: {
    path: string;
    text: string;
    error: string;
    fetchedAt: number;
    isFetching: boolean;
    /** The text and path last applied, so an unchanged vimrc keeps the `:set` changes made since. */
    appliedKey: string;
} = {
    path: '',
    text: '',
    error: '',
    fetchedAt: 0,
    isFetching: false,
    appliedKey: '',
};

/** Reads the vimrc when it's stale, then applies it through `view` if it changed. */
function syncVimrc(view: EditorView, path: string) {
    const apply = () => {
        const key = JSON.stringify([vimrcCache.path, vimrcCache.text, vimrcCache.error]);
        if (key === vimrcCache.appliedKey) {
            return;
        }
        vimrcCache.appliedKey = key;
        if (vimrcCache.text) {
            applyVimrc({
                path: vimrcCache.path,
                text: vimrcCache.text,
                error: vimrcCache.error,
                view,
            });
        } else {
            clearVimrc(vimrcCache.error);
        }
    };
    if (
        vimrcCache.isFetching ||
        (vimrcCache.path === path && Date.now() - vimrcCache.fetchedAt < vimrcMaxAgeMs)
    ) {
        apply();
        return;
    }
    vimrcCache.isFetching = true;
    notesClient
        .call('readVimrc', {path})
        .then(({text, error}) => {
            /** No vimrc at the default path just means the user has none. */
            const isMissingDefault = path === defaultVimrcPath && error.includes('ENOENT');
            Object.assign(vimrcCache, {path, text, error: isMissingDefault ? '' : error});
        })
        .catch((error: unknown) => {
            Object.assign(vimrcCache, {path, text: '', error: `Couldn't read ${path}: ${String(error)}`});
        })
        .finally(() => {
            vimrcCache.fetchedAt = Date.now();
            vimrcCache.isFetching = false;
            if (!view.dom.isConnected) {
                return;
            }
            apply();
        });
}

function createEditorView(
    params: Readonly<{
        parent: HTMLElement;
        isVimEnabled: boolean;
        displayOptions: DisplayOptions;
        save(): void;
        onEdit(text: string): void;
        onCursor(state: EditorState): void;
        /** Typed text, before it's inserted. Returns true when it took the text instead. */
        onTypedText(view: EditorView, text: string): boolean;
    }>,
) {
    return new EditorView({
        parent: params.parent,
        root: params.parent.getRootNode() as Document | ShadowRoot,
        state: EditorState.create({
            doc: '',
            extensions: [
                /** First, so vim's keys win over the rest. */
                vimCompartment.of(createVimExtension(params.isVimEnabled)),
                keymap.of([
                    {
                        key: 'Mod-s',
                        preventDefault: true,
                        run() {
                            params.save();
                            return true;
                        },
                    },
                    {
                        key: 'Tab',
                        run: insertTabOrSpaces,
                        shift: indentLess,
                    },
                    ...defaultKeymap,
                    ...historyKeymap,
                    ...searchKeymap,
                ]),
                history(),
                drawSelection(),
                highlightSelectionMatches(),
                search({top: false}),
                markdown(),
                syntaxHighlighting(notesHighlight),
                displayCompartment.of(createDisplayExtension(params.displayOptions)),
                /** Read-only until the note loads, so typing can't race the load. */
                editableCompartment.of(createEditableExtension(false)),
                placeholder('Notes for this chat. Saved to disk as you type.'),
                EditorView.inputHandler.of((view, _from, _to, text) => params.onTypedText(view, text)),
                /** Ahead of vim, which takes keys in normal mode before they become typed text. */
                Prec.highest(
                    EditorView.domEventHandlers({
                        keydown(event, view) {
                            if (
                                event.key.length !== 1 ||
                                event.ctrlKey ||
                                event.metaKey ||
                                event.altKey ||
                                !params.onTypedText(view, event.key)
                            ) {
                                return false;
                            }
                            event.preventDefault();
                            return true;
                        },
                    }),
                ),
                notesTheme,
                EditorView.updateListener.of((update) => {
                    if (
                        update.docChanged &&
                        !update.transactions.some((transaction) =>
                            transaction.annotation(externalChange),
                        )
                    ) {
                        params.onEdit(update.state.doc.toString());
                    }
                    if (update.docChanged || update.selectionSet) {
                        params.onCursor(update.state);
                    }
                }),
            ],
        }),
    });
}

function findCursor(state: EditorState) {
    const {head, from, to} = state.selection.main;
    const line = state.doc.lineAt(head);
    return {
        line: line.number,
        column: head - line.from + 1,
        selected: to - from,
    };
}

function formatTime(time: number) {
    return new Date(time).toLocaleTimeString(undefined, {
        hour: 'numeric',
        minute: '2-digit',
        second: '2-digit',
    });
}

/** How long a `:set` answer or error stays in the status bar. */
const vimMessageMs = 6000;

function formatAge(time: number) {
    const date = new Date(time);
    return date.toDateString() === new Date().toDateString()
        ? formatTime(time)
        : date.toLocaleDateString(undefined, {month: 'short', day: 'numeric'});
}

const VirNotesPluginPane = defineElement<{
    noteKey: NoteKey;
    context: AppContext;
    /** This pane group's saved notes that no tab shows. */
    closedNotes: ReadonlyArray<NoteSummary>;
    /** Opens a closed note in a tab beside this one. */
    openNote: (noteId: string) => void;
    /** Closes this note's tab. */
    close: () => void;
    isMobile: boolean;
}>()({
    tagName: 'vir-notes-plugin-pane',
    styles: css`
        :host {
            position: relative;
            display: flex;
            flex-direction: column;
            box-sizing: border-box;
            height: 100%;
            min-height: 0;
        }

        .editor {
            flex: 1;
            min-height: 0;
            overflow: hidden;
        }

        .status-bar {
            display: flex;
            align-items: center;
            gap: 12px;
            flex-shrink: 0;
            padding: 2px 10px;
            border-top: 1px solid color-mix(in srgb, currentColor 15%, transparent);
            font-size: 11px;
            white-space: nowrap;
            overflow: hidden;
        }

        .status-bar > * {
            opacity: 0.75;
        }

        .status {
            flex: 1;
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
        }

        .failed {
            color: #f85149;
            opacity: 1;
        }

        .vim-message {
            opacity: 1;
        }

        button {
            padding: 0 4px;
            border: none;
            background: none;
            color: inherit;
            font: inherit;
            cursor: pointer;
        }

        .status-bar button:hover {
            opacity: 1;
            text-decoration: underline;
        }

        button.delete:hover {
            color: #f85149;
        }

        .backdrop {
            position: absolute;
            inset: 0;
            z-index: 1;
        }

        .closed-notes {
            position: absolute;
            right: 8px;
            bottom: 24px;
            z-index: 2;
            display: flex;
            flex-direction: column;
            width: min(420px, calc(100% - 16px));
            max-height: 60%;
            overflow: auto;
            padding: 4px;
            border: 1px solid color-mix(in srgb, currentColor 20%, transparent);
            border-radius: 6px;
            background: var(--vira-default-bg, Canvas);
            box-shadow: 0 2px 12px rgba(0, 0, 0, 0.25);
            font-size: 12px;
        }

        .closed-notes-title {
            padding: 2px 6px 4px;
            opacity: 0.6;
        }

        .closed-note {
            display: flex;
            align-items: center;
            gap: 8px;
            border-radius: 4px;
        }

        .closed-note:hover {
            background: color-mix(in srgb, currentColor 8%, transparent);
        }

        .closed-note .open {
            flex: 1;
            min-width: 0;
            display: flex;
            gap: 8px;
            padding: 4px 6px;
            text-align: left;
        }

        .closed-note .preview {
            flex: 1;
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            font-family: 'MesloLGS NF', Menlo, ui-monospace, monospace;
        }

        .closed-note .time {
            opacity: 0.55;
            white-space: nowrap;
        }

        .closed-note .delete {
            padding: 4px 6px;
            opacity: 0.6;
        }

        .closed-note .delete:hover {
            opacity: 1;
        }
    `,
    state() {
        return {
            report: {
                status: SaveStatus.Loading,
                savedAt: 0,
                error: '',
            } as EditorReport,
            cursor: {line: 1, column: 1, selected: 0},
            charCount: 0,
            isClosedNotesOpen: false,
            /** The key bar's Ctrl, waiting for the next typed letter. */
            isCtrlArmed: false,
            /** Bumped when vim's options, vimrc, or message change, to redraw with them. */
            vimRevision: 0,
            /** Mutated directly, since none of it is rendered. */
            holder: {
                editor: undefined as NoteEditor | undefined,
                view: undefined as EditorView | undefined,
                /** What the editor view was last set up with, as JSON. */
                appliedConfig: '',
                /** The newest `close` input, for the editor view's callbacks. */
                close: (() => undefined) as () => void,
                removeVimListener: undefined as undefined | (() => void),
                /** Mirrors `isCtrlArmed` for the editor view's input handler. */
                isCtrlArmed: false,
                messageTimer: undefined as ReturnType<typeof setTimeout> | undefined,
            },
        };
    },
    init({inputs, state, updateState}) {
        state.holder.editor = new NoteEditor(inputs.noteKey, (report) => {
            updateState({report});
        });
        state.holder.removeVimListener = listenToVimConfig(() => {
            updateState({vimRevision: state.vimRevision + 1});
            /** Redraws once more to hide the vim message when it expires. */
            clearTimeout(state.holder.messageTimer);
            state.holder.messageTimer = setTimeout(() => {
                updateState({vimRevision: state.vimRevision + 1});
            }, vimMessageMs);
        });
    },
    cleanup({state}) {
        state.holder.editor?.dispose();
        state.holder.editor = undefined;
        state.holder.view?.destroy();
        state.holder.view = undefined;
        state.holder.removeVimListener?.();
        clearTimeout(state.holder.messageTimer);
    },
    render({inputs, state, updateState, host}) {
        const holder = state.holder;
        holder.close = inputs.close;
        if (holder.editor && !isSameNote(holder.editor.key, inputs.noteKey)) {
            holder.editor.dispose();
            holder.editor = new NoteEditor(inputs.noteKey, (report) => {
                updateState({report});
            });
            if (holder.view) {
                holder.editor.attach(holder.view);
            }
        }

        const settings: EditorSettings = inputs.context.readPluginSettings(notesSettingsOwner);
        const displayOptions = resolveDisplayOptions(settings);
        const config = JSON.stringify([settings.isVimEnabled, displayOptions]);
        if (holder.view && holder.appliedConfig !== config) {
            holder.view.dispatch({
                effects: [
                    vimCompartment.reconfigure(createVimExtension(settings.isVimEnabled)),
                    displayCompartment.reconfigure(createDisplayExtension(displayOptions)),
                ],
            });
            holder.appliedConfig = config;
        }
        if (holder.view && settings.isVimEnabled) {
            syncVimrc(holder.view, settings.vimrcPath);
        }

        function save() {
            void holder.editor?.save();
        }

        function updateCursor(editorState: EditorState) {
            updateState({
                cursor: findCursor(editorState),
                charCount: editorState.doc.length,
            });
        }

        function setCtrlArmed(isCtrlArmed: boolean) {
            holder.isCtrlArmed = isCtrlArmed;
            updateState({isCtrlArmed});
        }

        function handleKeyBarAction(action: KeyBarAction) {
            const view = holder.view;
            if (!view) {
                return;
            }
            if (action.kind === 'ctrl') {
                setCtrlArmed(!holder.isCtrlArmed);
                return;
            }
            setCtrlArmed(false);
            if (action.kind === 'key') {
                pressKey(view, action.typed);
            } else if (action.kind === 'command') {
                action.run(view);
            } else {
                pasteFromClipboard(view).catch((error: unknown) => {
                    alert(`Couldn't read the clipboard: ${String(error)}`);
                });
            }
        }

        const isKeyBarShown =
            settings.keyBar === KeyBarMode.Always ||
            (settings.keyBar === KeyBarMode.Mobile && inputs.isMobile);

        async function deleteThisNote() {
            const editor = holder.editor;
            if (
                !editor ||
                !confirm("Delete this note for good? It won't be recoverable, and its tab closes.")
            ) {
                return;
            }
            editor.discard();
            try {
                await deleteNote(editor.key);
            } catch (error) {
                alert(`Couldn't delete the note: ${String(error)}`);
                return;
            }
            holder.close();
        }

        async function deleteClosedNote(note: NoteSummary) {
            if (!confirm(`Delete "${note.preview}" for good? It won't be recoverable.`)) {
                return;
            }
            try {
                await deleteNote({...inputs.noteKey, noteId: note.noteId});
            } catch (error) {
                alert(`Couldn't delete the note: ${String(error)}`);
            }
        }

        const statusText = {
            [SaveStatus.Loading]: state.report.error || 'Loading…',
            [SaveStatus.Saved]: state.report.savedAt
                ? `Saved ${formatTime(state.report.savedAt)}`
                : 'Empty note',
            [SaveStatus.Unsaved]: 'Editing…',
            [SaveStatus.Saving]: 'Saving…',
            [SaveStatus.Failed]: state.report.error,
        }[state.report.status];

        const vimMessage = readVimMessage();
        const isVimMessageShown =
            settings.isVimEnabled && !!vimMessage.text && Date.now() - vimMessage.at < vimMessageMs;
        const vimrc = readVimrcReport();

        function renderVimrcBadge() {
            if (!settings.isVimEnabled) {
                return nothing;
            } else if (vimrc.error) {
                return html`
                    <span class="failed" title=${vimrc.error}>vimrc error</span>
                `;
            } else if (!vimrc.path) {
                return html`
                    <span>vim</span>
                `;
            }
            const title = vimrc.skippedLines.length
                ? `${vimrc.path}: these lines have no effect here:\n\n${vimrc.skippedLines.join('\n')}`
                : `${vimrc.path}: every line applied`;
            return html`
                <span title=${title}>
                    vim + vimrc${vimrc.skippedLines.length
                        ? ` (${vimrc.skippedLines.length} skipped)`
                        : ''}
                </span>
            `;
        }

        function renderClosedNotes() {
            if (!state.isClosedNotesOpen || !inputs.closedNotes.length) {
                return nothing;
            }
            return html`
                <div
                    class="backdrop"
                    ${listen('click', () => updateState({isClosedNotesOpen: false}))}
                ></div>
                <div
                    class="closed-notes"
                    ${listen('keydown', (event) => {
                        if (event.key === 'Escape') {
                            updateState({isClosedNotesOpen: false});
                        }
                    })}
                >
                    <div class="closed-notes-title">This thread's closed notes</div>
                    ${inputs.closedNotes.map(
                        (note) => html`
                            <div class="closed-note">
                                <button
                                    class="open"
                                    title="Open in a new tab"
                                    ${listen('click', () => {
                                        updateState({isClosedNotesOpen: false});
                                        inputs.openNote(note.noteId);
                                    })}
                                >
                                    <span class="preview">${note.preview || '(blank)'}</span>
                                    <span class="time">${formatAge(note.updatedAt)}</span>
                                </button>
                                <button
                                    class="delete"
                                    title="Delete for good"
                                    ${listen('click', () => void deleteClosedNote(note))}
                                >
                                    Delete
                                </button>
                            </div>
                        `,
                    )}
                </div>
            `;
        }

        /**
         * Builds the editor in `container`. Also runs after a moved tab re-attaches: the app moves
         * a tab by detaching and re-attaching its pane, which resets this element's state and
         * destroys the old editor while keeping the container, so `onDomCreated` doesn't run again.
         */
        function createView(container: HTMLElement) {
            if (holder.view) {
                return;
            }
            container.replaceChildren();
            const view = createEditorView({
                parent: container,
                isVimEnabled: settings.isVimEnabled,
                displayOptions,
                save,
                onEdit(text) {
                    holder.editor?.handleEdit(text);
                },
                onCursor: updateCursor,
                onTypedText(editorView, text) {
                    if (!holder.isCtrlArmed || text.length !== 1) {
                        return false;
                    }
                    setCtrlArmed(false);
                    pressCtrlKey(editorView, text.toLowerCase());
                    return true;
                },
            });
            holder.view = view;
            holder.appliedConfig = config;
            registerEditorActions(view, {
                save,
                close() {
                    /** Let a `:wq` save start before the tab closes. */
                    setTimeout(() => holder.close());
                },
            });
            holder.editor?.attach(view);
            if (settings.isVimEnabled) {
                syncVimrc(view, settings.vimrcPath);
            }
        }

        if (!holder.view) {
            /** After this render, so a re-attached pane's container is in place. */
            queueMicrotask(() => {
                const container = host.shadowRoot?.querySelector('.editor');
                if (container instanceof HTMLElement && host.isConnected) {
                    createView(container);
                }
            });
        }

        return html`
            <div
                class="editor"
                ${onDomCreated((element) => {
                    createView(element as HTMLElement);
                })}
            ></div>
            ${renderClosedNotes()}
            <div class="status-bar">
                ${isVimMessageShown
                    ? html`
                          <span class="status vim-message" title=${vimMessage.text}>
                              ${vimMessage.text}
                          </span>
                      `
                    : html`
                          <span
                              class="status ${state.report.status === SaveStatus.Failed
                                  ? 'failed'
                                  : ''}"
                              title=${statusText}
                          >
                              ${statusText}
                          </span>
                      `}
                <span>
                    Ln ${state.cursor.line}, Col
                    ${state.cursor.column}${state.cursor.selected
                        ? ` (${state.cursor.selected} selected)`
                        : ''}
                </span>
                <span>${state.charCount} chars</span>
                ${renderVimrcBadge()}
                ${inputs.closedNotes.length
                    ? html`
                          <button
                              title="This thread's notes that no tab shows"
                              ${listen('click', () =>
                                  updateState({isClosedNotesOpen: !state.isClosedNotesOpen}),
                              )}
                          >
                              Closed notes (${inputs.closedNotes.length})
                          </button>
                      `
                    : nothing}
                <button
                    class="delete"
                    title="Delete this note for good and close its tab"
                    ${listen('click', () => void deleteThisNote())}
                >
                    Delete
                </button>
            </div>
            ${isKeyBarShown
                ? html`
                      <${VirNotesKeyBar.assign({
                          isVimEnabled: settings.isVimEnabled,
                          isCtrlArmed: state.isCtrlArmed,
                          onAction: handleKeyBarAction,
                      })}></${VirNotesKeyBar}>
                  `
                : nothing}
        `;
    },
});

function findNoteKey(
    params: Readonly<
        Pick<PaneGroupView, 'folder' | 'scope'> & {
            tabId: string;
            noteId: string;
        }
    >,
): NoteKey {
    return {
        folder: params.folder,
        scope: params.scope || '',
        noteId: params.noteId || params.tabId,
    };
}

type SavedNotesList = Readonly<{
    folder: string;
    scope: string;
    notes: ReadonlyArray<NoteSummary>;
    fetchedAt: number;
}>;

/** How long a pane group trusts its list of saved notes. */
const listMaxAgeMs = 15_000;

/** Keeps each pane group's saved notes, for the Closed notes list. */
const savedNotesExtension: PaneGroupExtension<undefined, Observable<SavedNotesList>> = (() => {
    const fetching = new WeakSet<Observable<SavedNotesList>>();

    function refresh(run: Observable<SavedNotesList>, folder: string, scope: string) {
        if (fetching.has(run)) {
            return;
        }
        fetching.add(run);
        void notesClient
            .call('listNotes', {folder, scope})
            .then(({notes}) => {
                run.setValue({folder, scope, notes, fetchedAt: Date.now()});
            })
            .catch(() => {
                run.setValue({...run.value, fetchedAt: Date.now()});
            })
            .finally(() => {
                fetching.delete(run);
            });
    }

    return {
        id: 'notes-saved-list',
        create({folder}) {
            const run = new Observable<SavedNotesList>({
                defaultValue: {folder, scope: '', notes: [], fetchedAt: 0},
            });
            let refreshTimer: ReturnType<typeof setTimeout> | undefined;
            notesClient.listen('noteChanged', (change) => {
                if (change.folder === run.value.folder && change.scope === run.value.scope) {
                    clearTimeout(refreshTimer);
                    refreshTimer = setTimeout(() => {
                        refresh(run, run.value.folder, run.value.scope);
                    }, 1000);
                }
            });
            notesClient.listen('noteDeleted', (deleted) => {
                if (deleted.folder === run.value.folder && deleted.scope === run.value.scope) {
                    run.setValue({
                        ...run.value,
                        notes: run.value.notes.filter((note) => note.noteId !== deleted.noteId),
                    });
                }
            });
            return run;
        },
        /** Runs inside the pane group's render, like the pane's `render`, so it must not throw. */
        sync({run, view}) {
            try {
                syncSavedNotes(run, view);
            } catch (error) {
                console.error(error);
            }
        },
    };

    function syncSavedNotes(run: Observable<SavedNotesList>, view: PaneGroupView) {
        const scope = view.scope || '';
        const current = run.value;
        if (
            current.folder !== view.folder ||
            current.scope !== scope ||
            Date.now() - current.fetchedAt > listMaxAgeMs
        ) {
            refresh(run, view.folder, scope);
        }
    }
})();

/** The pane group's saved notes that none of its tabs show, newest first. */
function findClosedNotes(view: PaneGroupView) {
    const openNoteIds = new Set(
        Object.values(view.layout.tabs)
            .filter((tab) => tab.kind === notesPluginId)
            .map((tab) => {
                const noteId = tab.state?.['noteId'];
                return typeof noteId === 'string' && noteId ? noteId : tab.id;
            }),
    );
    /** Read without `findExtensionRun`, which throws, taking the whole pane group down with it. */
    const run = view.extensionRuns[savedNotesExtension.id] as Observable<SavedNotesList> | undefined;
    if (!run) {
        return [];
    }
    const list = run.value;
    return list.folder === view.folder && list.scope === (view.scope || '')
        ? list.notes.filter((note) => !openNoteIds.has(note.noteId))
        : [];
}

/** The group holding `tabId`, so a reopened note opens beside it. */
function findGroupId(view: PaneGroupView, tabId: string) {
    return Object.entries(view.layout.groups).find(([, group]) => group.tabIds.includes(tabId))?.[0];
}

const notesPane: PaneDefinition<typeof notesTabStateShape> = {
    id: notesPluginId,
    tabStateShape: notesTabStateShape,
    label() {
        return 'Notes';
    },
    /** Closed notes are reopened from a note's Closed notes list instead. */
    newTabEntries() {
        return [
            {
                label: 'Notes',
                state: undefined,
            },
        ];
    },
    icon: notesIcon,
    mounting: PaneMounting.OnceDisplayed,
    isAvailable() {
        return true;
    },
    /**
     * Runs inside the pane group's own render, where an error would replace every tab of the group
     * with the error's text. So a failure here shows only in this tab.
     */
    render(params) {
        try {
            return renderNotesPane(params);
        } catch (error) {
            console.error(error);
            return html`
                <div style="padding: 12px; color: #f85149;">
                    The note couldn't show: ${error instanceof Error ? error.message : String(error)}
                </div>
            `;
        }
    },
};

function renderNotesPane(params: PaneRenderParams<typeof notesTabStateShape>) {
    return html`
        <${VirNotesPluginPane.assign({
            noteKey: findNoteKey({
                folder: params.folder,
                scope: params.scope,
                tabId: params.tabId,
                noteId: params.tabState.noteId,
            }),
            context: params.context,
            isMobile: params.isMobile,
            closedNotes: findClosedNotes(params),
            openNote(noteId) {
                void params.openNewTab({
                    kind: notesPluginId,
                    groupId: findGroupId(params, params.tabId),
                    state: {noteId},
                });
            },
            close() {
                params.writeLayout((current) => closeTab(current, params.tabId));
            },
        })}></${VirNotesPluginPane}>
    `;
}

export default definePlugin({
    id: notesPluginId,
    name: 'Notes',
    description: 'Scratch-pad tabs for jotting notes beside a chat, saved to disk as you type.',
    panes: [
        notesPane,
    ],
    paneGroupExtensions: [
        savedNotesExtension,
    ],
    settings: notesSettings,
});
