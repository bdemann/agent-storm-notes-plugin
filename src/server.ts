import type {PluginServerDefinition} from '@agent-storm/core/server';
import {createHash} from 'node:crypto';
import {access, mkdir, open, readdir, readFile, rename, rm, stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {createPreview, notesApi, type NoteKey, type NoteSummary} from './notes-api.js';

/**
 * Each note is one file: a first line of JSON naming the note, then the note's text exactly as
 * typed, so it reads fine with `cat` if the app ever won't start.
 */
type NoteHeader = NoteKey & {updatedAt: number};

type StoredNote = Readonly<{
    header: NoteHeader;
    text: string;
}>;

/** How long notes stay in the trash before they're deleted for good. */
const trashMaxAgeMs = 30 * 24 * 60 * 60 * 1000;
/** How often notes of deleted folders are moved to the trash. */
const pruneIntervalMs = 60 * 60 * 1000;

/** Notes are keyed by id alone, so a tab moved to another pane group keeps its note. */
function toFileName(noteId: string) {
    return `${createHash('sha256').update(noteId).digest('hex').slice(0, 32)}.md`;
}

function parseNote(contents: string): StoredNote | undefined {
    const newline = contents.indexOf('\n');
    if (newline < 0) {
        return undefined;
    }
    try {
        const header: unknown = JSON.parse(contents.slice(0, newline));
        if (
            header &&
            typeof header === 'object' &&
            'folder' in header &&
            'noteId' in header &&
            typeof header.folder === 'string' &&
            typeof header.noteId === 'string'
        ) {
            const fields = header as Partial<NoteHeader>;
            return {
                header: {
                    folder: header.folder,
                    scope: typeof fields.scope === 'string' ? fields.scope : '',
                    noteId: header.noteId,
                    updatedAt: typeof fields.updatedAt === 'number' ? fields.updatedAt : 0,
                },
                text: contents.slice(newline + 1),
            };
        }
    } catch {
        /** Not a note file. */
    }
    return undefined;
}

function serializeNote({header, text}: StoredNote) {
    return `${JSON.stringify(header)}\n${text}`;
}

/** Writes beside the target, flushes to disk, then renames over it, so a crash never leaves half a note. */
async function writeFileDurably(path: string, contents: string) {
    const tempPath = `${path}.${process.pid}.tmp`;
    const handle = await open(tempPath, 'w');
    try {
        await handle.writeFile(contents, 'utf8');
        await handle.sync();
    } finally {
        await handle.close();
    }
    await rename(tempPath, path);
}

async function doesPathExist(path: string) {
    try {
        await access(path);
        return true;
    } catch {
        return false;
    }
}

function expandHome(path: string) {
    return path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path;
}

function createNoteStore(dataDir: string) {
    const notesDir = join(dataDir, 'notes');
    /**
     * Emptied notes and notes of deleted folders go here instead of being deleted, in case that was
     * a mistake. Cleared after {@link trashMaxAgeMs}.
     */
    const trashDir = join(dataDir, 'trash');
    /** Each note's pending work, so two writes to one note never interleave. */
    const queues = new Map<string, Promise<unknown>>();

    function notePath(noteId: string) {
        return join(notesDir, toFileName(noteId));
    }

    async function readStored(path: string) {
        try {
            return parseNote(await readFile(path, 'utf8'));
        } catch {
            return undefined;
        }
    }

    function queue<T>(path: string, work: () => Promise<T>) {
        const previous = queues.get(path) || Promise.resolve();
        const next = previous.catch(() => undefined).then(work);
        queues.set(path, next);
        void next.finally(() => {
            if (queues.get(path) === next) {
                queues.delete(path);
            }
        });
        return next;
    }

    async function moveToTrash(path: string, noteId: string) {
        await rename(
            path,
            join(trashDir, `${toFileName(noteId).replace(/\.md$/, '')}-${Date.now()}.md`),
        ).catch(() => undefined);
    }

    async function listFiles(dir: string) {
        return (await readdir(dir).catch(() => [])).filter((name) => name.endsWith('.md'));
    }

    return {
        async init() {
            await mkdir(notesDir, {recursive: true});
            await mkdir(trashDir, {recursive: true});
            /** Notes saved before they were keyed by id alone. */
            await Promise.all(
                (await listFiles(notesDir)).map(async (fileName) => {
                    const stored = await readStored(join(notesDir, fileName));
                    if (stored && fileName !== toFileName(stored.header.noteId)) {
                        await rename(
                            join(notesDir, fileName),
                            notePath(stored.header.noteId),
                        ).catch(() => undefined);
                    }
                }),
            );
        },
        async read(key: Readonly<NoteKey>) {
            const path = notePath(key.noteId);
            return queue(path, async () => {
                const stored = await readStored(path);
                if (
                    stored &&
                    (stored.header.folder !== key.folder || stored.header.scope !== key.scope)
                ) {
                    /** Its tab moved to another pane group, so its closed-notes list follows. */
                    await writeFileDurably(
                        path,
                        serializeNote({
                            header: {...stored.header, folder: key.folder, scope: key.scope},
                            text: stored.text,
                        }),
                    );
                }
                return {
                    text: stored?.text || '',
                    updatedAt: stored?.header.updatedAt || 0,
                };
            });
        },
        /** Resolves to the saved copy's time and whether this write became it. */
        write(key: Readonly<NoteKey>, text: string, updatedAt: number) {
            const path = notePath(key.noteId);
            return queue(path, async () => {
                const stored = await readStored(path);
                if (stored && stored.header.updatedAt > updatedAt) {
                    return {updatedAt: stored.header.updatedAt, isSaved: false};
                }
                if (!text) {
                    if (stored) {
                        await moveToTrash(path, key.noteId);
                    }
                    return {updatedAt, isSaved: true};
                }
                await writeFileDurably(
                    path,
                    serializeNote({
                        header: {
                            folder: key.folder,
                            scope: key.scope,
                            noteId: key.noteId,
                            updatedAt,
                        },
                        text,
                    }),
                );
                return {updatedAt, isSaved: true};
            });
        },
        /** Waits for the note's pending writes, so none of them brings it back. */
        delete(noteId: string) {
            const path = notePath(noteId);
            return queue(path, async () => {
                await rm(path, {force: true});
            });
        },
        /** A pane group's saved notes, newest first. */
        async list({folder, scope}: Readonly<Pick<NoteKey, 'folder' | 'scope'>>) {
            const notes: NoteSummary[] = [];
            await Promise.all(
                (await listFiles(notesDir)).map(async (fileName) => {
                    const stored = await readStored(join(notesDir, fileName));
                    if (
                        stored &&
                        stored.text &&
                        stored.header.folder === folder &&
                        stored.header.scope === scope
                    ) {
                        notes.push({
                            noteId: stored.header.noteId,
                            preview: createPreview(stored.text),
                            updatedAt: stored.header.updatedAt,
                        });
                    }
                }),
            );
            return notes.sort((a, b) => b.updatedAt - a.updatedAt);
        },
        /**
         * Like the app does with a deleted folder's tabs, moves the notes of folders that are gone,
         * such as a deleted worktree's, to the trash. Then empties old trash.
         */
        async prune() {
            const folderExists = new Map<string, Promise<boolean>>();
            await Promise.all(
                (await listFiles(notesDir)).map(async (fileName) => {
                    const path = join(notesDir, fileName);
                    const stored = await readStored(path);
                    if (!stored) {
                        return;
                    }
                    const {folder, noteId} = stored.header;
                    if (!folderExists.has(folder)) {
                        folderExists.set(folder, doesPathExist(folder));
                    }
                    if (!(await folderExists.get(folder))) {
                        await queue(path, () => moveToTrash(path, noteId));
                    }
                }),
            );
            await Promise.all(
                (await listFiles(trashDir)).map(async (fileName) => {
                    const path = join(trashDir, fileName);
                    const {mtimeMs} = await stat(path).catch(() => ({mtimeMs: Date.now()}));
                    if (Date.now() - mtimeMs > trashMaxAgeMs) {
                        await rm(path, {force: true});
                    }
                }),
            );
        },
    };
}

const notesServer: PluginServerDefinition<typeof notesApi> = {
    api: notesApi,
    async start({dataDir, emit}) {
        const store = createNoteStore(dataDir);
        await store.init();
        void store.prune();
        const pruneTimer = setInterval(() => void store.prune(), pruneIntervalMs);
        return {
            calls: {
                async readNote(key) {
                    return await store.read(key);
                },
                async writeNote({text, updatedAt, writerId, ...key}) {
                    const result = await store.write(key, text, updatedAt);
                    if (result.isSaved) {
                        emit('noteChanged', {...key, text, updatedAt, writerId});
                    }
                    return {updatedAt: result.updatedAt};
                },
                async listNotes(request) {
                    return {notes: await store.list(request)};
                },
                async deleteNote(key) {
                    await store.delete(key.noteId);
                    emit('noteDeleted', key);
                    return {};
                },
                async readVimrc({path}) {
                    if (!path.trim()) {
                        return {text: '', error: ''};
                    }
                    try {
                        return {text: await readFile(expandHome(path.trim()), 'utf8'), error: ''};
                    } catch (error) {
                        return {
                            text: '',
                            error: `Couldn't read ${path}: ${error instanceof Error ? error.message : String(error)}`,
                        };
                    }
                },
            },
            stop() {
                clearInterval(pruneTimer);
            },
        };
    },
};

export default notesServer;
