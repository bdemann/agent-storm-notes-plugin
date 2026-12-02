import {insertTab} from '@codemirror/commands';
import {bracketMatching, indentUnit} from '@codemirror/language';
import {EditorSelection, EditorState, type Extension} from '@codemirror/state';
import {
    EditorView,
    gutter,
    GutterMarker,
    highlightActiveLine,
    highlightTrailingWhitespace,
    highlightWhitespace,
    type Command,
} from '@codemirror/view';
import {getCM, vim, Vim} from '@replit/codemirror-vim';

/**
 * What the editor shows and how it indents. Vim mode lets `:set` and the vimrc change each one by its
 * vim option name.
 */
export type DisplayOptions = {
    number: boolean;
    relativenumber: boolean;
    cursorline: boolean;
    list: boolean;
    wrap: boolean;
    tabstop: number;
    shiftwidth: number;
    expandtab: boolean;
    scrolloff: number;
    showmatch: boolean;
    /** `unnamed` or `unnamedplus` copies every yank and delete to the system clipboard. */
    clipboard: string;
};

type OptionName = keyof DisplayOptions;

const optionSpecs: Readonly<
    Record<OptionName, Readonly<{type: 'boolean' | 'number' | 'string'; aliases: string[]}>>
> = {
    number: {type: 'boolean', aliases: ['nu']},
    relativenumber: {type: 'boolean', aliases: ['rnu']},
    cursorline: {type: 'boolean', aliases: ['cul']},
    list: {type: 'boolean', aliases: []},
    wrap: {type: 'boolean', aliases: []},
    tabstop: {type: 'number', aliases: ['ts']},
    shiftwidth: {type: 'number', aliases: ['sw']},
    expandtab: {type: 'boolean', aliases: ['et']},
    scrolloff: {type: 'number', aliases: ['so']},
    showmatch: {type: 'boolean', aliases: ['sm']},
    clipboard: {type: 'string', aliases: ['cb']},
};

/**
 * Options the editor already behaves by, or that only mean something in terminal vim. Setting them
 * is fine and does nothing, so a vimrc full of them doesn't read as broken.
 */
const inertOptions: Readonly<Record<string, 'boolean' | 'string' | 'number'>> = {
    ignorecase: 'boolean',
    ic: 'boolean',
    smartcase: 'boolean',
    scs: 'boolean',
    incsearch: 'boolean',
    is: 'boolean',
    hlsearch: 'boolean',
    hls: 'boolean',
    autoindent: 'boolean',
    ai: 'boolean',
    smarttab: 'boolean',
    sta: 'boolean',
    softtabstop: 'number',
    sts: 'number',
    linebreak: 'boolean',
    lbr: 'boolean',
    backspace: 'string',
    bs: 'string',
    hidden: 'boolean',
    hid: 'boolean',
    ruler: 'boolean',
    ru: 'boolean',
    showcmd: 'boolean',
    sc: 'boolean',
    showmode: 'boolean',
    smd: 'boolean',
};

const defaultOptions: Omit<DisplayOptions, 'wrap'> = {
    number: false,
    relativenumber: false,
    cursorline: true,
    list: false,
    tabstop: 4,
    shiftwidth: 4,
    expandtab: false,
    scrolloff: 0,
    showmatch: false,
    clipboard: '',
};

/** What the vimrc and `:set` changed, shared by every note in the window like vim's global options. */
let overrides: Partial<DisplayOptions> = {};
/** The plugin's own Wrap lines setting, which `:set wrap` overrides. */
let baseWrap = true;
const listeners = new Set<() => void>();

export type VimrcReport = Readonly<{
    path: string;
    /** Lines that did nothing here, such as plugins and colors. */
    skippedLines: ReadonlyArray<string>;
    error: string;
}>;

let vimrcReport: VimrcReport = {path: '', skippedLines: [], error: ''};
/** The last `:set` answer or error, shown in the status bar. */
let vimMessage = {text: '', at: 0};

function notify() {
    listeners.forEach((listener) => listener());
}

/** Runs `listener` whenever an option, the vimrc report, or the vim message changes. */
export function listenToVimConfig(listener: () => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function readVimrcReport() {
    return vimrcReport;
}

export function readVimMessage() {
    return vimMessage;
}

function showVimMessage(text: string) {
    vimMessage = {text, at: Date.now()};
    notify();
}

export function resolveDisplayOptions(
    params: Readonly<{isWrapped: boolean; isVimEnabled: boolean}>,
): DisplayOptions {
    baseWrap = params.isWrapped;
    const base: DisplayOptions = {...defaultOptions, wrap: params.isWrapped};
    return params.isVimEnabled ? {...base, ...overrides} : base;
}

function readOption(name: OptionName) {
    return name in overrides
        ? overrides[name]
        : name === 'wrap'
          ? baseWrap
          : defaultOptions[name as Exclude<OptionName, 'wrap'>];
}

(Object.keys(optionSpecs) as OptionName[]).forEach((name) => {
    const {type, aliases} = optionSpecs[name];
    Vim.defineOption(name, undefined, type, aliases, (value: unknown) => {
        if (value === undefined) {
            return readOption(name);
        }
        const parsed = type === 'number' ? Number(value) : value;
        if (type === 'number' && !Number.isFinite(parsed)) {
            return;
        }
        if (readOption(name) !== parsed) {
            overrides = {...overrides, [name]: parsed};
            notify();
        }
        return;
    });
});
Object.entries(inertOptions).forEach(([name, type]) => {
    Vim.defineOption(name, type === 'boolean' ? false : type === 'number' ? 0 : '', type);
});

function isKnownOption(name: string) {
    return !(Vim.getOption(name) instanceof Error);
}

/**
 * Runs one `:set` argument, like `number`, `nolist`, `rnu!`, `ts=2`, or `sw?`. Returns what to show
 * the user: the value asked for, or why it failed. Empty when there's nothing to show.
 */
function applySetArgument(
    argument: string,
    cm: Parameters<typeof Vim.setOption>[2],
): Readonly<{message: string; isError: boolean}> {
    const equalsIndex = argument.indexOf('=');
    let name = equalsIndex < 0 ? argument : argument.slice(0, equalsIndex);
    let value: string | boolean | undefined =
        equalsIndex < 0 ? undefined : argument.slice(equalsIndex + 1);
    let isQuery = false;
    let isToggle = false;
    if (name.endsWith('?')) {
        isQuery = true;
        name = name.slice(0, -1);
    } else if (name.endsWith('!')) {
        isToggle = true;
        name = name.slice(0, -1);
    } else if (name.startsWith('inv') && isKnownOption(name.slice(3))) {
        isToggle = true;
        name = name.slice(3);
    }
    if (/[+^-]$/.test(name)) {
        return {message: `Not supported here: ${argument}`, isError: true};
    }
    if (!isKnownOption(name) && name.startsWith('no') && value === undefined) {
        name = name.slice(2);
        value = false;
    }
    if (!isKnownOption(name)) {
        return {message: `Unknown option: ${name}`, isError: true};
    }
    const current = Vim.getOption(name, cm);
    const isBoolean = typeof current === 'boolean';
    if (isQuery || (!isBoolean && value === undefined)) {
        return {
            message: isBoolean ? `${current ? '' : 'no'}${name}` : `${name}=${String(current)}`,
            isError: false,
        };
    }
    if (isBoolean) {
        if (isToggle) {
            value = !current;
        } else if (value === undefined) {
            value = true;
        } else if (typeof value === 'string') {
            return {message: `Invalid argument: ${argument}`, isError: true};
        }
    }
    const result: unknown = Vim.setOption(name, value, cm);
    return result instanceof Error
        ? {message: result.message, isError: true}
        : {message: '', isError: false};
}

type VimCodeMirror = NonNullable<ReturnType<typeof getCM>>;

/** Vim's own `:set` only reads its first argument, so `:set nu rnu list!` sets only `nu`. */
Vim.defineEx('set', 'se', (cm, params) => {
    const messages = (params.args || [])
        .map((argument) => applySetArgument(argument, cm).message)
        .filter(Boolean);
    if (messages.length) {
        showVimMessage(messages.join('  '));
    }
});

/** What vim's `:w` and `:q` do in each editor. */
const editorActions = new WeakMap<
    EditorView,
    Readonly<{
        save(): void;
        close(): void;
    }>
>();

export function registerEditorActions(
    view: EditorView,
    actions: Readonly<{save(): void; close(): void}>,
) {
    editorActions.set(view, actions);
}

function findActions(cm: VimCodeMirror) {
    return editorActions.get(cm.cm6);
}

Vim.defineEx('write', 'w', (cm) => {
    findActions(cm)?.save();
});
Vim.defineEx('quit', 'q', (cm) => {
    findActions(cm)?.close();
});
Vim.defineEx('wq', 'wq', (cm) => {
    findActions(cm)?.save();
    findActions(cm)?.close();
});
Vim.defineEx('xit', 'x', (cm) => {
    findActions(cm)?.save();
    findActions(cm)?.close();
});

/**
 * Reads a `:move` address, like `'>+1`, `'<-2`, `.`, `$`, `0`, or `5`, as a 1-based line number. The
 * visual marks resolve to the command's range, which is what `:'<,'>` gives it.
 */
function parseAddress(
    address: string,
    params: Readonly<{rangeStart: number; rangeEnd: number; cursor: number; lineCount: number}>,
) {
    const match = /^\s*('<|'>|\.|\$|\d+)?((?:\s*[+-]\s*\d*)*)\s*$/.exec(address);
    if (!match) {
        return undefined;
    }
    const base = match[1] || '.';
    let line =
        base === "'<"
            ? params.rangeStart
            : base === "'>"
              ? params.rangeEnd
              : base === '.'
                ? params.cursor
                : base === '$'
                  ? params.lineCount
                  : Number(base);
    for (const [, sign, count] of (match[2] || '').matchAll(/([+-])\s*(\d*)/g)) {
        line += (sign === '+' ? 1 : -1) * (count ? Number(count) : 1);
    }
    return line;
}

type VimPosition = {line: number; ch: number};
type VimBookmark = {find(): VimPosition | undefined; clear(): void};
type VimMarkState = {
    marks?: Record<string, VimBookmark | undefined>;
    lastSelection?: {
        anchorMark: VimBookmark;
        headMark: VimBookmark;
        anchor: VimPosition;
        head: VimPosition;
    };
};

/**
 * Moves the visual marks and the selection `gv` restores along with lines that `:move` moved by
 * `delta`, since rewriting the lines would leave them where the lines were.
 */
function captureMarkShift(cm: VimCodeMirror, firstLine: number, lastLine: number, delta: number) {
    const vimState = (cm as unknown as {state: {vim?: VimMarkState}}).state.vim;
    const shift = (position: VimPosition | undefined) =>
        position && position.line >= firstLine && position.line <= lastLine
            ? {line: position.line + delta, ch: position.ch}
            : position;
    const lastSelection = vimState?.lastSelection;
    const anchor = shift(lastSelection?.anchorMark.find() || lastSelection?.anchor);
    const head = shift(lastSelection?.headMark.find() || lastSelection?.head);
    const markPositions = (['<', '>'] as const).map(
        (name) => [name, shift(vimState?.marks?.[name]?.find())] as const,
    );
    return () => {
        if (lastSelection && anchor && head) {
            lastSelection.anchorMark.clear();
            lastSelection.headMark.clear();
            lastSelection.anchorMark = cm.setBookmark(anchor) as unknown as VimBookmark;
            lastSelection.headMark = cm.setBookmark(head) as unknown as VimBookmark;
            lastSelection.anchor = anchor;
            lastSelection.head = head;
        }
        markPositions.forEach(([name, position]) => {
            if (vimState?.marks && position) {
                vimState.marks[name]?.clear();
                vimState.marks[name] = cm.setBookmark(position) as unknown as VimBookmark;
            }
        });
    };
}

/** Vim's `:move`, which the vim mode lacks, for mappings like `vnoremap J :m '>+1<CR>gv=gv`. */
Vim.defineEx('move', 'm', (cm, params) => {
    const view = cm.cm6;
    const doc = view.state.doc;
    const cursor = doc.lineAt(view.state.selection.main.head).number;
    const start = params.line + 1;
    const end = (params.lineEnd ?? params.line) + 1;
    const target = parseAddress(params.argString || '', {
        rangeStart: start,
        rangeEnd: end,
        cursor,
        lineCount: doc.lines,
    });
    if (target === undefined || target < 0 || target > doc.lines) {
        showVimMessage(`Invalid address: ${params.argString}`);
        return;
    }
    if (target >= start && target < end) {
        showVimMessage('Cannot move a range of lines into itself');
        return;
    }
    if (target === start - 1 || target === end) {
        return;
    }
    /** The lines from the first moved one through the last, in their new order. */
    const firstLine = Math.min(start, target + 1);
    const lastLine = Math.max(end, target);
    const block = doc.sliceString(doc.line(start).from, doc.line(end).to);
    const others =
        target > end
            ? doc.sliceString(doc.line(end + 1).from, doc.line(target).to)
            : doc.sliceString(doc.line(target + 1).from, doc.line(start - 1).to);
    const delta = target > end ? target - end : target + 1 - start;
    const restoreMarks = captureMarkShift(cm, start - 1, end - 1, delta);
    view.dispatch({
        changes: {
            from: doc.line(firstLine).from,
            to: doc.line(lastLine).to,
            insert: target > end ? `${others}\n${block}` : `${block}\n${others}`,
        },
        userEvent: 'move.line',
    });
    restoreMarks();
    /** Vim leaves the cursor on the last moved line. */
    view.dispatch({
        selection: EditorSelection.cursor(view.state.doc.line(end + delta).from),
    });
});

/** `clipboard=unnamed(plus)`: copies every yank and delete into the system clipboard too. */
(() => {
    const controller = Vim.getRegisterController() as unknown as {
        pushText(registerName: string | undefined, operator: string, text: string, ...rest: unknown[]): void;
    };
    const pushText = controller.pushText.bind(controller);
    controller.pushText = (registerName, operator, text, ...rest) => {
        pushText(registerName, operator, text, ...rest);
        if (
            String(readOption('clipboard')).includes('unnamed') &&
            (!registerName || registerName === '"')
        ) {
            void navigator.clipboard?.writeText(text).catch(() => undefined);
        }
    };
})();

const setCommands = new Set([
    'set',
    'se',
    'setglobal',
    'setg',
    'setlocal',
    'setl',
]);

const mapCommands: Readonly<Record<string, string>> = {
    map: 'map',
    nmap: 'nmap',
    nm: 'nmap',
    vmap: 'vmap',
    vm: 'vmap',
    xmap: 'vmap',
    xm: 'vmap',
    omap: 'omap',
    imap: 'imap',
    im: 'imap',
    noremap: 'noremap',
    no: 'noremap',
    nnoremap: 'nnoremap',
    nn: 'nnoremap',
    vnoremap: 'vnoremap',
    vn: 'vnoremap',
    xnoremap: 'vnoremap',
    xn: 'vnoremap',
    onoremap: 'onoremap',
    inoremap: 'inoremap',
    ino: 'inoremap',
    unmap: 'unmap',
};

const mapContexts: Readonly<Record<string, string | undefined>> = {
    map: undefined,
    noremap: undefined,
    nmap: 'normal',
    nnoremap: 'normal',
    vmap: 'visual',
    vnoremap: 'visual',
    imap: 'insert',
    inoremap: 'insert',
};

type MappingStep = Readonly<{ex: string} | {key: string}>;

/**
 * Splits a mapping's right side into keys and the ex commands among them, like `:m '>+1<CR>gv=gv`
 * into the command `m '>+1` and the keys `g v = g v`. A `:` starts a command at the start or after
 * `<Esc>`, `<C-c>`, or another command's `<CR>`, where it can't be a motion's argument like `f:`.
 */
function parseMappingSteps(rightSide: string): MappingStep[] {
    const tokens = rightSide.match(/<[^<>\s]+>|[\s\S]/g) || [];
    const steps: MappingStep[] = [];
    let exText: string | undefined;
    tokens.forEach((token) => {
        if (exText !== undefined) {
            if (/^<(CR|Enter|Return)>$/i.test(token)) {
                steps.push({ex: exText});
                exText = undefined;
            } else {
                exText += /^<Space>$/i.test(token) ? ' ' : token;
            }
            return;
        }
        const previous = steps.at(-1);
        const isCommandStart =
            token === ':' &&
            (!previous ||
                'ex' in previous ||
                /^<(Esc|C-c|C-\[)>$/i.test(previous.key));
        if (isCommandStart) {
            exText = '';
        } else {
            steps.push({key: token});
        }
    });
    if (exText !== undefined) {
        /** A command left for the user to finish: replay it as keys, like vim does. */
        steps.push({key: ':'}, ...[...exText].map((key) => ({key})));
    }
    return steps;
}

let mappingActionCount = 0;

/**
 * Maps keys whose right side runs ex commands, which the vim mode would replay as keys into the
 * `:` prompt, where they get lost. Runs the commands directly instead, with the keys between them.
 * Returns false for a mapping without commands, which the vim mode handles itself.
 */
function applyExMapping(mapCommand: string, argumentText: string) {
    const match = /^(\S+)\s+([\s\S]+)$/.exec(argumentText);
    if (!match || !(mapCommand in mapContexts)) {
        return false;
    }
    const [, leftSide = '', rightSide = ''] = match;
    const steps = parseMappingSteps(rightSide);
    if (!steps.some((step) => 'ex' in step)) {
        return false;
    }
    const actionName = `notesExMapping${mappingActionCount++}`;
    Vim.defineAction(actionName, (cm: VimCodeMirror, _actionArgs: unknown, vimState: {visualMode?: boolean}) => {
        let isVisual = !!vimState.visualMode;
        /** After the key that triggered the mapping is done, like keys typed in order. */
        queueMicrotask(() => {
            steps.forEach((step) => {
                if ('ex' in step) {
                    let input = step.ex;
                    if (isVisual) {
                        /** What vim types after `:` in visual mode. */
                        Vim.exitVisualMode(cm);
                        isVisual = false;
                        if (!input.startsWith("'<")) {
                            input = `'<,'>${input}`;
                        }
                    }
                    Vim.handleEx(cm, input);
                } else {
                    Vim.handleKey(cm, step.key, 'mapping');
                }
            });
        });
    });
    const context = mapContexts[mapCommand];
    Vim.mapCommand(leftSide, 'action', actionName, {}, context ? {context} : {});
    return true;
}

/** Splits `set a b c`'s arguments, keeping escaped spaces, like in `set listchars=space:\ `. */
function splitSetArguments(text: string) {
    return (text.match(/(?:\\.|\S)+/g) || []).map((argument) => argument.replaceAll('\\ ', ' '));
}

/**
 * Applies the vimrc lines this editor can use: `set` options, the map commands, and `mapleader`.
 * The rest, like plugins, colors, and autocommands, are reported as skipped. Clears the mappings and
 * `:set` changes of the vimrc applied before.
 */
export function applyVimrc(
    params: Readonly<{path: string; text: string; error: string; view: EditorView}>,
) {
    const cm = getCM(params.view);
    if (!cm) {
        return;
    }
    Vim.mapclear();
    overrides = {};
    let leader = '\\';
    const skippedLines: string[] = [];
    params.text.split('\n').forEach((rawLine) => {
        const line = rawLine.trim();
        if (!line || line.startsWith('"')) {
            return;
        }
        const leaderMatch = /^let\s+(?:g:)?mapleader\s*=\s*(["'])(.*)\1\s*$/.exec(line);
        if (leaderMatch) {
            leader = leaderMatch[2] === '\\<Space>' ? ' ' : (leaderMatch[2] ?? '\\');
            return;
        }
        const [command = '', ...rest] = line.split(/\s+/);
        if (setCommands.has(command)) {
            /** `set ts=4 " comment` */
            const argumentText = line.slice(command.length).replace(/\s+".*$/, '');
            splitSetArguments(argumentText).forEach((argument) => {
                const result = applySetArgument(argument, cm);
                if (result.isError) {
                    skippedLines.push(`set ${argument}  (${result.message})`);
                }
            });
            return;
        }
        const mapCommand = mapCommands[command];
        if (mapCommand) {
            const argumentText = line
                .slice(command.length)
                .trimStart()
                .replace(/^(?:<(?:silent|buffer|nowait|unique)>\s*)+/i, '')
                .replaceAll(/<leader>/gi, leader === ' ' ? '<Space>' : leader);
            if (/<(expr|Plug|SID)>/i.test(argumentText)) {
                skippedLines.push(line);
                return;
            }
            try {
                if (!applyExMapping(mapCommand, argumentText)) {
                    Vim.handleEx(cm, `${mapCommand} ${argumentText}`);
                }
            } catch {
                skippedLines.push(line);
            }
            return;
        }
        skippedLines.push(line);
    });
    vimrcReport = {path: params.path, skippedLines, error: params.error};
    notify();
}

export function clearVimrc(error = '') {
    Vim.mapclear();
    overrides = {};
    vimrcReport = {path: '', skippedLines: [], error};
    notify();
}

class LineNumberMarker extends GutterMarker {
    constructor(readonly text: string) {
        super();
    }

    override eq(other: LineNumberMarker) {
        return other.text === this.text;
    }

    override toDOM() {
        return document.createTextNode(this.text);
    }
}

/** Vim's `number` and `relativenumber`, alone or together. */
function createLineNumbers(options: Pick<DisplayOptions, 'number' | 'relativenumber'>) {
    return gutter({
        class: 'cm-lineNumbers',
        lineMarker(view, line) {
            const doc = view.state.doc;
            const lineNumber = doc.lineAt(line.from).number;
            if (!options.relativenumber) {
                return new LineNumberMarker(String(lineNumber));
            }
            const cursorLine = doc.lineAt(view.state.selection.main.head).number;
            return new LineNumberMarker(
                lineNumber === cursorLine
                    ? String(options.number ? lineNumber : 0)
                    : String(Math.abs(lineNumber - cursorLine)),
            );
        },
        lineMarkerChange: options.relativenumber ? (update) => update.selectionSet : null,
        initialSpacer(view) {
            return new LineNumberMarker(String(view.state.doc.lines));
        },
        updateSpacer(_spacer, update) {
            return new LineNumberMarker(String(update.state.doc.lines));
        },
    });
}

export function createDisplayExtension(options: DisplayOptions): Extension {
    return [
        options.number || options.relativenumber ? createLineNumbers(options) : [],
        options.cursorline ? highlightActiveLine() : [],
        options.list
            ? [
                  highlightWhitespace(),
                  highlightTrailingWhitespace(),
              ]
            : [],
        options.wrap ? EditorView.lineWrapping : [],
        EditorState.tabSize.of(Math.max(1, options.tabstop)),
        indentUnit.of(
            options.expandtab ? ' '.repeat(Math.max(1, options.shiftwidth || options.tabstop)) : '\t',
        ),
        options.scrolloff
            ? EditorView.scrollMargins.of((view) => ({
                  top: options.scrolloff * view.defaultLineHeight,
                  bottom: options.scrolloff * view.defaultLineHeight,
              }))
            : [],
        options.showmatch ? bracketMatching() : [],
    ];
}

export function createVimExtension(isVimEnabled: boolean): Extension {
    return isVimEnabled ? vim({status: true}) : [];
}

/** Tab inserts a tab, or with `expandtab`, spaces up to the next indent stop. */
export const insertTabOrSpaces: Command = (view) => {
    const unit = view.state.facet(indentUnit);
    const selection = view.state.selection.main;
    if (unit === '\t' || !selection.empty) {
        return insertTab(view);
    }
    const column = selection.head - view.state.doc.lineAt(selection.head).from;
    const spaces = unit.length - (column % unit.length);
    view.dispatch(
        view.state.update(view.state.replaceSelection(' '.repeat(spaces)), {
            scrollIntoView: true,
            userEvent: 'input',
        }),
    );
    return true;
};
