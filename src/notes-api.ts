import type {PluginApiDefinition} from '@agent-storm/common';
import {defineShape} from 'object-shape-tester';

/** Matches the manifest's `id`. */
export const notesPluginId = 'notes';

/**
 * Which note a request is about. A note belongs to the pane group it was opened in: a folder's
 * own tabs, or a scoped group such as a Build thread's.
 */
const noteKeyShape = {
    folder: '',
    /** The pane group's scope, empty for a folder's own tabs. */
    scope: '',
    noteId: '',
};

const noteCalls = {
    readNote: {
        requestShape: defineShape(noteKeyShape),
        responseShape: defineShape({
            text: '',
            /** `Date.now()` of the last saved change, 0 when the note has never been saved. */
            updatedAt: 0,
        }),
    },
    /**
     * Saves the whole note. A write older than the saved copy is dropped, so a late request can't
     * undo a newer one. Saving empty text deletes the note.
     */
    writeNote: {
        requestShape: defineShape({
            ...noteKeyShape,
            text: '',
            updatedAt: 0,
            /** The window that wrote it, so that window ignores its own change event. */
            writerId: '',
        }),
        responseShape: defineShape({
            /** The saved copy's time, newer than the request's when the write was dropped. */
            updatedAt: 0,
        }),
    },
    /** Every saved note of a pane group, newest first. */
    listNotes: {
        requestShape: defineShape({
            folder: '',
            scope: '',
        }),
        responseShape: defineShape({
            notes: [
                {
                    noteId: '',
                    /** The note's first non-blank line, shortened. */
                    preview: '',
                    updatedAt: 0,
                },
            ],
        }),
    },
    /** Removes the note's file for good, skipping the trash. Notes are found by `noteId` alone. */
    deleteNote: {
        requestShape: defineShape(noteKeyShape),
        responseShape: defineShape({}),
    },
    /** The vimrc file the editor's vim mode applies, read on the server since it's on disk. */
    readVimrc: {
        requestShape: defineShape({
            /** May start with `~`. Empty for none. */
            path: '',
        }),
        responseShape: defineShape({
            text: '',
            /** Empty when read, or when there's no path. */
            error: '',
        }),
    },
};

const noteEvents = {
    /** A note was saved, so other windows showing it update. */
    noteChanged: defineShape({
        ...noteKeyShape,
        text: '',
        updatedAt: 0,
        writerId: '',
    }),
    /** A note was deleted, so menus and lists drop it. */
    noteDeleted: defineShape(noteKeyShape),
};

export type NoteKey = typeof noteCalls.readNote.requestShape.runtimeType;
export type NoteSummary =
    (typeof noteCalls)['listNotes']['responseShape']['runtimeType']['notes'][number];
export type NoteChange = typeof noteEvents.noteChanged.runtimeType;

/**
 * Written out instead of with `definePluginApi` so the server bundle doesn't need
 * `@agent-storm/common` at runtime.
 */
export const notesApi: PluginApiDefinition<typeof noteCalls, typeof noteEvents> = {
    pluginId: notesPluginId,
    calls: noteCalls,
    events: noteEvents,
};

/** The first non-blank line, shortened, for menus. */
export function createPreview(text: string) {
    const line =
        text
            .split('\n')
            .map((entry) => entry.trim())
            .find(Boolean) || '';
    return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}
