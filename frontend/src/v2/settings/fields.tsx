/**
 * One control per setting. Each saves itself: a switch or a select when it
 * changes, a text field on Enter or when focus leaves it, a key or password on
 * Enter or Save. Each shows its own "Saved" or the server's reason.
 */
import { Dialog } from '@base-ui/react/dialog';
import { Field } from '@base-ui/react/field';
import { Switch } from '@base-ui/react/switch';
import { useSuspenseQuery } from '@tanstack/react-query';
import { useId, useState, type ReactNode } from 'react';
import { errorText } from '../api/queries';
import { configQuery, secretIsSet, type Config, type ConfigUpdate, type SecretField } from '../api/settings';
import { useSaveSetting } from './useSaveSetting';

type Editable = keyof Config & keyof ConfigUpdate;
type FieldsOf<V> = { [K in Editable]-?: NonNullable<Config[K]> extends V ? K : never }[Editable];
export type BoolField = FieldsOf<boolean>;
export type TextField = FieldsOf<string>;
export type NumberField = FieldsOf<number>;

export const inputClass =
    'block w-full min-w-0 rounded-md border border-line bg-raised px-3 py-2 text-base text-ink sm:text-sm placeholder:text-faint focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60';
export const buttonClass =
    'shrink-0 rounded-md border border-line bg-surface px-3 py-2 text-sm font-medium text-ink hover:bg-raised focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50';
const rowClass = 'flex flex-col gap-1.5 px-3 py-2.5';
const labelClass = 'text-sm font-medium text-ink';
const helpClass = 'text-sm text-muted text-pretty';

type SaveState = ReturnType<typeof useSaveSetting>;

/** "Saving", "Saved" (and whether a restart is needed), or why the save failed. */
export function SaveStatus({ save }: { save: SaveState }) {
    if (save.isPending) return <p className="text-xs text-faint" role="status">Saving…</p>;
    if (save.isError) {
        return (
            <p className="text-xs text-bad" role="alert">
                Not saved: {errorText(save.error)}
            </p>
        );
    }
    if (save.isSuccess) {
        const restart = save.data?.restart_required_labels?.length;
        return (
            <p className={`text-xs ${restart ? 'text-warn' : 'text-good'}`} role="status">
                Saved{restart ? '. Takes effect after Engram restarts.' : ''}
            </p>
        );
    }
    return null;
}

/** A result line under a check button: good, a warning, or a problem. */
export function CheckResult({ tone, children }: { tone: 'good' | 'warn' | 'bad'; children: ReactNode }) {
    const color = tone === 'good' ? 'text-good' : tone === 'warn' ? 'text-warn' : 'text-bad';
    return (
        <p className={`text-xs ${color}`} role="status">
            {children}
        </p>
    );
}

/** An on/off setting. Saves the moment it is flipped. */
export function ToggleSetting({
    field,
    label,
    help,
    children,
}: {
    field: BoolField;
    label: string;
    help?: ReactNode;
    /** Shown under the row while the switch is on (settings that depend on it). */
    children?: ReactNode;
}) {
    const { data: config } = useSuspenseQuery(configQuery());
    const save = useSaveSetting();
    const checked = Boolean(config[field]);
    return (
        <>
            <Field.Root className={rowClass} data-setting={field}>
                <div className="flex items-start gap-3">
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <Field.Label className={labelClass}>{label}</Field.Label>
                        {help && <Field.Description className={helpClass}>{help}</Field.Description>}
                    </div>
                    <Switch.Root
                        checked={checked}
                        onCheckedChange={(next) => save.mutate({ [field]: next })}
                        className="relative mt-0.5 inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full bg-line p-0.5 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface data-[checked]:bg-accent"
                    >
                        <Switch.Thumb className="size-5 rounded-full bg-white shadow transition-transform data-[checked]:translate-x-5" />
                    </Switch.Root>
                </div>
                <SaveStatus save={save} />
            </Field.Root>
            {checked && children}
        </>
    );
}

/**
 * A text setting. Saves on Enter or when focus leaves it; Escape puts the saved
 * value back. `check` adds a button that tests what is typed.
 */
export function TextSetting({
    field,
    label,
    help,
    placeholder,
    type = 'text',
    check,
    suggestions,
}: {
    field: TextField;
    label: string;
    help?: ReactNode;
    placeholder?: string;
    type?: 'text' | 'url';
    check?: (value: string) => ReactNode;
    /** Offered as the user types (a native datalist); any other value is allowed. */
    suggestions?: string[];
}) {
    const { data: config } = useSuspenseQuery(configQuery());
    const save = useSaveSetting();
    const saved = (config[field] as string | null | undefined) ?? '';
    // Only while being edited; otherwise the field shows what the server has.
    const [draft, setDraft] = useState<string | null>(null);
    const value = draft ?? saved;
    const listId = useId();

    const commit = () => {
        if (draft === null) return;
        // The cache takes the new value at once (and puts the old one back on failure).
        setDraft(null);
        if (draft !== saved) save.mutate({ [field]: draft });
    };

    return (
        <Field.Root className={rowClass} data-setting={field}>
            <Field.Label className={labelClass}>{label}</Field.Label>
            {help && <Field.Description className={helpClass}>{help}</Field.Description>}
            <div className="flex flex-wrap gap-2">
                <Field.Control
                    type={type}
                    value={value}
                    placeholder={placeholder}
                    spellCheck={false}
                    autoComplete="off"
                    list={suggestions?.length ? listId : undefined}
                    onValueChange={(next) => setDraft(next)}
                    onBlur={commit}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter') event.currentTarget.blur();
                        if (event.key === 'Escape') setDraft(null);
                    }}
                    className={`${inputClass} flex-1 basis-56`}
                />
                {check?.(value)}
                {suggestions && suggestions.length > 0 && (
                    <datalist id={listId}>
                        {suggestions.map((s) => (
                            <option key={s} value={s} />
                        ))}
                    </datalist>
                )}
            </div>
            <SaveStatus save={save} />
        </Field.Root>
    );
}

/** A whole-number setting, kept within `min`..`max`. Saves on Enter or blur. */
export function NumberSetting({
    field,
    label,
    help,
    min,
    max,
    unit,
}: {
    field: NumberField;
    label: string;
    help?: ReactNode;
    min: number;
    max: number;
    unit?: string;
}) {
    const { data: config } = useSuspenseQuery(configQuery());
    const save = useSaveSetting();
    const saved = config[field] as number;
    const [draft, setDraft] = useState<string | null>(null);

    const commit = () => {
        if (draft === null) return;
        const parsed = Math.round(Number(draft));
        if (draft.trim() === '' || !Number.isFinite(parsed)) {
            setDraft(null);
            return;
        }
        const next = Math.min(max, Math.max(min, parsed));
        setDraft(null);
        if (next !== saved) save.mutate({ [field]: next });
    };

    return (
        <Field.Root className={rowClass} data-setting={field}>
            <Field.Label className={labelClass}>{label}</Field.Label>
            {help && <Field.Description className={helpClass}>{help}</Field.Description>}
            <div className="flex items-center gap-2">
                <Field.Control
                    type="number"
                    inputMode="numeric"
                    min={min}
                    max={max}
                    value={draft ?? String(saved)}
                    onValueChange={(next) => setDraft(next)}
                    onBlur={commit}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter') event.currentTarget.blur();
                        if (event.key === 'Escape') setDraft(null);
                    }}
                    className={`${inputClass} w-28`}
                />
                {unit && <span className="text-sm text-muted">{unit}</span>}
            </div>
            <SaveStatus save={save} />
        </Field.Root>
    );
}

export interface Choice {
    value: string;
    label: string;
}

/**
 * A pick-one setting. Saves when the choice changes. A native select, so a
 * phone shows its own picker. `toChanges` lets one choice set several fields.
 */
export function SelectSetting({
    field,
    label,
    help,
    choices,
    value,
    toChanges,
}: {
    field: string;
    label: string;
    help?: ReactNode;
    choices: Choice[];
    /** Defaults to the config field's value. */
    value?: string;
    toChanges?: (value: string) => ConfigUpdate | null;
}) {
    const { data: config } = useSuspenseQuery(configQuery());
    const save = useSaveSetting();
    const id = useId();
    const current = value ?? String(config[field as keyof Config] ?? '');
    // A stored value this screen doesn't know is still shown, not replaced.
    const all = choices.some((c) => c.value === current) ? choices : [...choices, { value: current, label: current }];
    return (
        <div className={rowClass} data-setting={field}>
            <label htmlFor={id} className={labelClass}>
                {label}
            </label>
            {help && (
                <p id={`${id}-help`} className={helpClass}>
                    {help}
                </p>
            )}
            <select
                id={id}
                value={current}
                aria-describedby={help ? `${id}-help` : undefined}
                onChange={(event) => {
                    const changes = toChanges ? toChanges(event.target.value) : { [field]: event.target.value };
                    if (changes) save.mutate(changes);
                }}
                className={`${inputClass} max-w-md`}
            >
                {all.map((choice) => (
                    <option key={choice.value} value={choice.value}>
                        {choice.label}
                    </option>
                ))}
            </select>
            <SaveStatus save={save} />
        </div>
    );
}

/**
 * A key, token or password. Write-only: the screen shows whether one is stored,
 * never the value. Leaving the field blank keeps the stored one.
 */
export function SecretSetting({
    field,
    label,
    help,
    placeholder,
    setText = 'Set',
    notSetText = 'Not set',
    check,
    onRemove,
}: {
    field: SecretField;
    label: string;
    help?: ReactNode;
    placeholder?: string;
    setText?: string;
    notSetText?: string;
    /** A test button; gets what is typed (blank = test the stored one, where the server can). */
    check?: (typed: string) => ReactNode;
    /** Only where the server can forget the stored value. */
    onRemove?: { label: string; confirm: string; run: () => Promise<unknown> };
}) {
    const { data: config } = useSuspenseQuery(configQuery());
    const save = useSaveSetting();
    const [draft, setDraft] = useState('');
    const isSet = secretIsSet(config, field);

    const submit = () => {
        if (!draft.trim()) return;
        save.mutate({ [field]: draft.trim() }, { onSuccess: () => setDraft('') });
    };

    return (
        <Field.Root className={rowClass} data-setting={field}>
            <div className="flex flex-wrap items-center gap-2">
                <Field.Label className={labelClass}>{label}</Field.Label>
                <span
                    className={`rounded-sm border px-1.5 text-xs font-medium ${
                        isSet ? 'border-good/40 text-good' : 'border-line text-muted'
                    }`}
                >
                    {isSet ? setText : notSetText}
                </span>
            </div>
            {help && <Field.Description className={helpClass}>{help}</Field.Description>}
            <form
                className="flex flex-wrap gap-2"
                onSubmit={(event) => {
                    event.preventDefault();
                    submit();
                }}
            >
                <Field.Control
                    type="password"
                    value={draft}
                    placeholder={placeholder ?? (isSet ? 'Enter a new value to replace it' : 'Enter a value')}
                    autoComplete="new-password"
                    spellCheck={false}
                    onValueChange={(next) => setDraft(next)}
                    className={`${inputClass} flex-1 basis-56`}
                />
                <button type="submit" className={buttonClass} disabled={!draft.trim() || save.isPending}>
                    Save
                </button>
                {check?.(draft.trim())}
                {onRemove && isSet && <RemoveButton {...onRemove} />}
            </form>
            <SaveStatus save={save} />
        </Field.Root>
    );
}

function RemoveButton({ label, confirm, run }: { label: string; confirm: string; run: () => Promise<unknown> }) {
    const [open, setOpen] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const remove = async () => {
        setBusy(true);
        setError(null);
        try {
            await run();
            setOpen(false);
        } catch (e) {
            setError(errorText(e));
        } finally {
            setBusy(false);
        }
    };
    return (
        <Dialog.Root open={open} onOpenChange={setOpen}>
            <Dialog.Trigger className={`${buttonClass} text-bad`}>Remove</Dialog.Trigger>
            <Dialog.Portal>
                <Dialog.Backdrop className="fixed inset-0 z-20 bg-black/50 backdrop-blur-sm" />
                <Dialog.Popup className="fixed inset-x-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-30 mx-auto max-w-md rounded-lg bg-surface p-4 text-ink shadow-lg border border-line focus:outline-none sm:top-1/3 sm:bottom-auto">
                    <Dialog.Title className="text-base font-semibold">{label}?</Dialog.Title>
                    <Dialog.Description className="mt-1 text-sm text-muted">{confirm}</Dialog.Description>
                    {error && (
                        <p className="mt-2 text-sm text-bad" role="alert">
                            {error}
                        </p>
                    )}
                    <div className="mt-4 flex justify-end gap-2">
                        <Dialog.Close className="rounded-md px-3 py-2 text-sm text-muted hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-accent">
                            Cancel
                        </Dialog.Close>
                        <button
                            type="button"
                            onClick={remove}
                            disabled={busy}
                            className="rounded-md bg-bad px-3 py-2 text-sm font-medium text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
                        >
                            Remove
                        </button>
                    </div>
                </Dialog.Popup>
            </Dialog.Portal>
        </Dialog.Root>
    );
}

/** A titled card of settings rows. */
export function Group({ title, help, children }: { title: string; help?: ReactNode; children: ReactNode }) {
    return (
        <section aria-label={title} className="flex flex-col gap-2">
            <div className="px-1">
                <h3 className="text-sm font-medium text-muted">{title}</h3>
                {help && <p className="mt-0.5 text-sm text-faint text-pretty">{help}</p>}
            </div>
            <div className="divide-y divide-line rounded-lg bg-surface border border-line">{children}</div>
        </section>
    );
}
