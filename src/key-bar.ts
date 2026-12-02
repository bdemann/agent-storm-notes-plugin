import {redo, undo} from '@codemirror/commands';
import {EditorView, runScopeHandlers} from '@codemirror/view';
import {getCM, Vim} from '@replit/codemirror-vim';
import {css, defineElement, html, listen} from 'element-vir';
import {
    createSizedIcon,
    LucideClipboardIcon,
    LucideRedo2Icon,
    LucideUndo2Icon,
    ViraIcon,
    viraThemeByKeys,
    type ViraIconSvg,
} from 'vira';

/** When a note shows the touch key bar. */
export enum KeyBarMode {
    Mobile = 'mobile',
    Always = 'always',
    Never = 'never',
}

/** A key the bar sends as if typed, by its `KeyboardEvent.key` and its vim key name. */
type TypedKey = Readonly<{
    key: string;
    vimKey: string;
}>;

/**
 * Sends `typed` to the editor like a hardware key: to vim first when vim mode is on, then, if vim
 * leaves it, such as an arrow in insert mode, to the editor's own keymap.
 */
export function pressKey(view: EditorView, typed: TypedKey, isCtrl = false) {
    const cm = getCM(view);
    if (cm && Vim.handleKey(cm, typed.vimKey, 'user')) {
        return;
    }
    const isHandled = runScopeHandlers(
        view,
        new KeyboardEvent('keydown', {
            key: typed.key,
            ctrlKey: isCtrl,
            bubbles: true,
            cancelable: true,
        }),
        'editor',
    );
    if (!isHandled && !isCtrl && typed.key.length === 1) {
        /** A character key neither took, like `:` in vim's insert mode: type it. */
        view.dispatch(view.state.replaceSelection(typed.key), {
            scrollIntoView: true,
            userEvent: 'input.type',
        });
    }
}

/** The bar's sticky Ctrl: the next typed letter arrives here as Ctrl plus that letter. */
export function pressCtrlKey(view: EditorView, letter: string) {
    pressKey(view, {key: letter, vimKey: `<C-${letter}>`}, true);
}

export async function pasteFromClipboard(view: EditorView) {
    const text = await navigator.clipboard.readText();
    if (text) {
        view.dispatch(view.state.replaceSelection(text), {
            scrollIntoView: true,
            userEvent: 'input.paste',
        });
    }
}

export type KeyBarAction =
    | Readonly<{kind: 'key'; typed: TypedKey}>
    | Readonly<{kind: 'ctrl'}>
    | Readonly<{kind: 'paste'}>
    | Readonly<{kind: 'command'; run(view: EditorView): boolean}>;

type BarButton = Readonly<{
    title: string;
    label?: string;
    icon?: ViraIconSvg;
    action: KeyBarAction;
}>;

const iconSize = 18;

const pasteButton: BarButton = {
    title: 'Paste from clipboard',
    icon: createSizedIcon(LucideClipboardIcon, iconSize),
    action: {kind: 'paste'},
};

const arrowButtons: ReadonlyArray<BarButton> = [
    {label: '←', title: 'Left arrow', action: {kind: 'key', typed: {key: 'ArrowLeft', vimKey: '<Left>'}}},
    {label: '↑', title: 'Up arrow', action: {kind: 'key', typed: {key: 'ArrowUp', vimKey: '<Up>'}}},
    {label: '↓', title: 'Down arrow', action: {kind: 'key', typed: {key: 'ArrowDown', vimKey: '<Down>'}}},
    {label: '→', title: 'Right arrow', action: {kind: 'key', typed: {key: 'ArrowRight', vimKey: '<Right>'}}},
];

const tabButton: BarButton = {
    label: 'tab',
    title: 'Tab',
    action: {kind: 'key', typed: {key: 'Tab', vimKey: '<Tab>'}},
};

/** Vim mode's keys: the ones phone keyboards lack or bury. */
const vimButtons: ReadonlyArray<BarButton> = [
    pasteButton,
    {label: 'ctrl', title: 'Ctrl: applies to the next letter you type', action: {kind: 'ctrl'}},
    {label: 'esc', title: 'Escape', action: {kind: 'key', typed: {key: 'Escape', vimKey: '<Esc>'}}},
    {label: ':', title: 'Command line', action: {kind: 'key', typed: {key: ':', vimKey: ':'}}},
    ...arrowButtons,
    tabButton,
];

const plainButtons: ReadonlyArray<BarButton> = [
    pasteButton,
    {
        title: 'Undo',
        icon: createSizedIcon(LucideUndo2Icon, iconSize),
        action: {kind: 'command', run: undo},
    },
    {
        title: 'Redo',
        icon: createSizedIcon(LucideRedo2Icon, iconSize),
        action: {kind: 'command', run: redo},
    },
    ...arrowButtons,
    tabButton,
];

/**
 * Touch keys for a note on a device without a hardware keyboard, like the terminal's. Every button
 * acts on `pointerdown` and cancels it, so a tap never takes focus from the editor and the soft
 * keyboard stays up.
 */
export const VirNotesKeyBar = defineElement<{
    isVimEnabled: boolean;
    isCtrlArmed: boolean;
    onAction: (action: KeyBarAction) => void;
}>()({
    tagName: 'vir-notes-plugin-key-bar',
    styles: css`
        :host {
            flex-grow: 0;
            flex-shrink: 0;
            display: flex;
            gap: 6px;
            padding: 6px;
            box-sizing: border-box;
            background: ${viraThemeByKeys.grey['behind-bg'].body.background.value};
            border-top: 1px solid ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
            /* Inside the iPhone home-indicator safe area when the keyboard is closed. */
            padding-bottom: max(6px, env(safe-area-inset-bottom));
        }

        button {
            display: flex;
            align-items: center;
            justify-content: center;
            flex-grow: 1;
            flex-shrink: 1;
            min-width: 0;
            min-height: 40px;
            padding: 0 4px;
            border: 1px solid ${viraThemeByKeys.grey['behind-bg'].decoration.background.value};
            border-radius: 6px;
            font: inherit;
            font-size: 16px;
            color: ${viraThemeByKeys.grey.foreground.body.foreground.value};
            background: ${viraThemeByKeys.grey['behind-fg']['small-body'].background.value};
            cursor: pointer;
            touch-action: manipulation;
            user-select: none;
        }

        button:active {
            background: ${viraThemeByKeys.grey['behind-bg'].body.background.value};
        }

        button[data-armed] {
            color: ${viraThemeByKeys.blue.foreground.body.foreground.value};
            border-color: ${viraThemeByKeys.blue.foreground.body.foreground.value};
        }
    `,
    init({host}) {
        host.setAttribute('role', 'toolbar');
        host.setAttribute('aria-label', 'Note keys');
        /**
         * IOS Safari still moves focus after a canceled `pointerdown`, through the tap's synthesized
         * mouse events, which would close the soft keyboard. Canceling `touchstart` stops them.
         */
        host.addEventListener(
            'touchstart',
            (event) => {
                event.preventDefault();
            },
            {passive: false},
        );
    },
    render({inputs}) {
        const buttons = inputs.isVimEnabled ? vimButtons : plainButtons;
        return buttons.map(
            (button) => html`
                <button
                    type="button"
                    title=${button.title}
                    aria-label=${button.title}
                    ?data-armed=${button.action.kind === 'ctrl' && inputs.isCtrlArmed}
                    ${listen('pointerdown', (event) => {
                        event.preventDefault();
                        inputs.onAction(button.action);
                    })}
                >
                    ${button.icon
                        ? html`
                              <${ViraIcon.assign({icon: button.icon})}></${ViraIcon}>
                          `
                        : button.label}
                </button>
            `,
        );
    },
});
