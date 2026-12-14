/**
 * Settings, Sign-in: Engram's own sign-in with an OpenID Connect provider
 * (Authentik is the tested one). The fields save together with Save. Turning
 * sign-in on runs the test, then sends you through a real sign-in; it is on
 * only once that sign-in comes back, so a wrong setting can't lock you out.
 * A field set by an ENGRAM_AUTH_* variable on the server is read-only here.
 *
 * While sign-in is off, saving and turning on from any computer but the
 * server need the setup code Engram writes to its own log (`setup_code_needed`).
 * While it is on, only admins (the admin groups, or everyone allowed in when
 * none are set) can change anything (`can_change`).
 */
import { Field } from '@base-ui/react/field';
import { Switch } from '@base-ui/react/switch';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type ReactNode } from 'react';
import {
    askForSetupCode,
    authSettingsKey,
    authSettingsQuery,
    disableAuth,
    meKey,
    saveAuthSettings,
    startEnable,
    testAuth,
    type AuthSettings,
    type AuthSettingsUpdate,
    type AuthTestResult,
} from '../api/auth';
import { errorText } from '../api/queries';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { CheckResult, buttonClass, inputClass } from './fields';

type TextKey = 'issuer' | 'client_id' | 'allowed_groups' | 'admin_groups' | 'groups_claim' | 'scopes' | 'public_url' | 'trusted_networks';
type Draft = Partial<Record<TextKey | 'client_secret' | 'session_hours' | 'media_links', string>>;

/** Settings that pick the provider; the server refuses changing them while sign-in is on. */
const PROVIDER_KEYS = new Set(['issuer', 'client_id', 'client_secret', 'scopes', 'public_url', 'groups_claim']);

const RETURN_WORDS: Record<string, { tone: 'good' | 'bad'; text: string }> = {
    enabled: { tone: 'good', text: 'Sign-in is on. You signed in, so it works.' },
    failed: { tone: 'bad', text: 'The sign-in didn’t finish, so sign-in is still off. Check the settings and test again.' },
    denied: { tone: 'bad', text: 'That account isn’t in an allowed group, so sign-in is still off.' },
    not_admin: {
        tone: 'bad',
        text: 'That account isn’t in the admin groups (the Admin groups setting below), so sign-in is still off. Whoever turns it on must be able to change it later.',
    },
};

const rowClass = 'flex flex-col gap-1.5 px-3 py-2.5';
const labelClass = 'text-sm font-medium text-ink';
const helpClass = 'text-sm text-muted text-pretty';

export function SignInSection({ search = globalThis.location?.search ?? '' }: { search?: string }) {
    const { data, error, isPending } = useQuery(authSettingsQuery());
    if (isPending) return <p className="px-1 text-sm text-muted">Loading…</p>;
    if (!data) return <CheckResult tone="bad">Couldn’t load the sign-in settings: {errorText(error)}</CheckResult>;
    return <SignInForm settings={data} returned={new URLSearchParams(search).get('sign_in')} />;
}

function SignInForm({ settings, returned }: { settings: AuthSettings; returned: string | null }) {
    const queryClient = useQueryClient();
    const [draft, setDraft] = useState<Draft>({});
    const [confirmOff, setConfirmOff] = useState(false);
    const [code, setCode] = useState('');
    const [everyone, setEveryone] = useState(false);
    const locked = new Set(settings.locked);
    const changed = Object.keys(draft).length > 0;
    const readOnly = !settings.can_change;
    const needsCode = settings.setup_code_needed && !code.trim();
    const groupsBlank = (draft.allowed_groups ?? settings.allowed_groups).trim() === '';

    const save = useMutation({
        mutationFn: (body: AuthSettingsUpdate) => saveAuthSettings(body),
        onSuccess: (next) => {
            queryClient.setQueryData(authSettingsKey(), next);
            setDraft({});
        },
    });
    const test = useMutation({ mutationFn: testAuth });
    const askCode = useMutation({ mutationFn: askForSetupCode });
    const enable = useMutation({
        mutationFn: () =>
            startEnable({ setup_code: settings.setup_code_needed ? code : null, allow_everyone: everyone }),
        // Off to the provider; the callback brings the browser back here.
        onSuccess: (url) => window.location.assign(url),
    });
    const disable = useMutation({
        mutationFn: disableAuth,
        onSuccess: (next) => {
            queryClient.setQueryData(authSettingsKey(), next);
            void queryClient.invalidateQueries({ queryKey: meKey() });
            setConfirmOff(false);
        },
    });

    const value = (key: keyof Draft): string => {
        if (draft[key] !== undefined) return draft[key];
        if (key === 'client_secret') return '';
        return String(settings[key] ?? '');
    };
    const edit = (key: keyof Draft, next: string) => {
        const saved = key === 'client_secret' ? '' : String(settings[key] ?? '');
        setDraft((d) => {
            const copy = { ...d };
            if (next === saved) delete copy[key];
            else copy[key] = next;
            return copy;
        });
    };
    const frozen = (key: string) => readOnly || locked.has(key) || (settings.enabled && PROVIDER_KEYS.has(key));
    const note = (key: string): ReactNode => {
        if (locked.has(key)) return `Set by ${settings.env_names[key] ?? 'the server'}.`;
        if (settings.enabled && PROVIDER_KEYS.has(key)) return 'Turn sign-in off to change this.';
        return null;
    };

    const submit = () => {
        const body: AuthSettingsUpdate = {};
        for (const [key, raw] of Object.entries(draft)) {
            if (key === 'session_hours') body.session_hours = Math.round(Number(raw));
            else if (key === 'media_links') body.media_links = raw === 'true';
            else (body as Record<string, string>)[key] = raw;
        }
        if (settings.setup_code_needed) body.setup_code = code;
        if (draft.allowed_groups !== undefined && draft.allowed_groups.trim() === '') body.allow_everyone = everyone;
        save.mutate(body);
    };

    const back = returned ? RETURN_WORDS[returned] : undefined;
    const enabledLocked = locked.has('enabled');

    return (
        <section aria-label="Sign-in" className="flex flex-col gap-2">
            <div className="px-1">
                <h3 className="text-sm font-medium text-muted">Sign-in</h3>
                <p className="mt-0.5 text-sm text-faint text-pretty">
                    Engram signs people in with an OpenID Connect provider such as Authentik. While it’s off, anyone who
                    can reach Engram can use it, unless a proxy in front signs them in.
                </p>
            </div>
            {back && <CheckResult tone={back.tone}>{back.text}</CheckResult>}

            <div className="divide-y divide-line rounded-lg border border-line bg-surface">
                <div className={`${rowClass} sm:flex-row sm:items-center sm:justify-between`}>
                    <div className="flex items-center gap-2">
                        <span className={labelClass}>Sign-in</span>
                        <span
                            className={`rounded-sm border px-1.5 text-xs font-medium ${
                                settings.enabled ? 'border-good/40 text-good' : 'border-line text-muted'
                            }`}
                        >
                            {settings.enabled ? 'On' : 'Off'}
                        </span>
                        {enabledLocked && <span className="text-xs text-faint">Set by {settings.env_names.enabled}.</span>}
                    </div>
                    <div className="flex flex-wrap gap-2">
                        <button
                            type="button"
                            className={buttonClass}
                            disabled={readOnly || !settings.complete || changed || test.isPending}
                            onClick={() => test.mutate()}
                        >
                            {test.isPending ? 'Testing…' : 'Test'}
                        </button>
                        {settings.enabled ? (
                            <button
                                type="button"
                                className={`${buttonClass} text-bad`}
                                disabled={readOnly || enabledLocked || disable.isPending}
                                onClick={() => setConfirmOff(true)}
                            >
                                Turn off
                            </button>
                        ) : (
                            <button
                                type="button"
                                className={buttonClass}
                                disabled={
                                    enabledLocked ||
                                    !settings.complete ||
                                    changed ||
                                    needsCode ||
                                    (groupsBlank && !everyone) ||
                                    enable.isPending
                                }
                                onClick={() => enable.mutate()}
                            >
                                {enable.isPending ? 'Testing…' : 'Turn on'}
                            </button>
                        )}
                    </div>
                </div>
                {!settings.enabled && !enabledLocked && (
                    <p className="px-3 py-2 text-xs text-faint text-pretty">
                        Turn on tests the settings, then has you sign in at the provider. Sign-in is on only if that
                        works. Locked out? Set ENGRAM_AUTH_ENABLED=false on the server and restart.
                    </p>
                )}
                {readOnly && (
                    <p className="px-3 py-2 text-sm text-muted text-pretty">
                        Only admins can change these settings while sign-in is on. Ask someone in the admin groups.
                    </p>
                )}
                {settings.setup_code_needed && (
                    <SetupCode
                        code={code}
                        onChange={setCode}
                        onAsk={() => askCode.mutate()}
                        asking={askCode.isPending}
                        asked={askCode.data}
                        askError={askCode.isError ? errorText(askCode.error) : null}
                    />
                )}
                {groupsBlank && !readOnly && (!settings.enabled || draft.allowed_groups !== undefined) && (
                    <label className="flex items-start gap-2 px-3 py-2.5 text-sm">
                        <input
                            type="checkbox"
                            className="mt-1"
                            checked={everyone}
                            onChange={(event) => setEveryone(event.target.checked)}
                        />
                        <span>
                            <span className="font-medium text-ink">Let everyone with an account at the provider sign in</span>
                            <span className="block text-muted text-pretty">
                                No allowed groups are set. Anyone who can sign in at your provider, for any app, could use
                                Engram. Set allowed groups instead unless that’s what you want.
                            </span>
                        </span>
                    </label>
                )}
                {test.data && <TestOutcome result={test.data} />}
                {test.isError && <Line tone="bad">{errorText(test.error)}</Line>}
                {enable.isError && <Line tone="bad">{errorText(enable.error)}</Line>}
                {disable.isError && <Line tone="bad">{errorText(disable.error)}</Line>}
            </div>

            <form
                className="divide-y divide-line rounded-lg border border-line bg-surface"
                onSubmit={(event) => {
                    event.preventDefault();
                    if (changed) submit();
                }}
            >
                <Text
                    label="Issuer"
                    help="The provider’s issuer URL. Authentik: https://auth.example.org/application/o/engram/"
                    type="url"
                    value={value('issuer')}
                    onChange={(v) => edit('issuer', v)}
                    disabled={frozen('issuer')}
                    note={note('issuer')}
                />
                <Text
                    label="Client ID"
                    value={value('client_id')}
                    onChange={(v) => edit('client_id', v)}
                    disabled={frozen('client_id')}
                    note={note('client_id')}
                />
                <Text
                    label="Client secret"
                    type="password"
                    badge={settings.client_secret ? 'Set' : 'Not set'}
                    placeholder={settings.client_secret ? 'Enter a new one to replace it' : 'Enter the secret'}
                    help="Leave blank for a public client (PKCE only)."
                    value={value('client_secret')}
                    onChange={(v) => edit('client_secret', v)}
                    disabled={frozen('client_secret')}
                    note={note('client_secret')}
                />
                <Text
                    label="Allowed groups"
                    help="Comma-separated. Blank: anyone the provider signs in."
                    value={value('allowed_groups')}
                    onChange={(v) => edit('allowed_groups', v)}
                    disabled={frozen('allowed_groups')}
                    note={note('allowed_groups')}
                />
                <Text
                    label="Admin groups"
                    help="While sign-in is on, only these groups can change these settings or turn sign-in off. Blank: everyone allowed in can."
                    value={value('admin_groups')}
                    onChange={(v) => edit('admin_groups', v)}
                    disabled={frozen('admin_groups')}
                    note={note('admin_groups')}
                />
                <Text
                    label="Groups claim"
                    help="The ID-token claim that lists groups. Authentik: groups."
                    value={value('groups_claim')}
                    onChange={(v) => edit('groups_claim', v)}
                    disabled={frozen('groups_claim')}
                    note={note('groups_claim')}
                />
                <Text
                    label="Scopes"
                    value={value('scopes')}
                    onChange={(v) => edit('scopes', v)}
                    disabled={frozen('scopes')}
                    note={note('scopes')}
                />
                <Text
                    label="Session length"
                    type="number"
                    unit="hours"
                    help="How long a sign-in lasts. 168 is a week; 720 (30 days) at most."
                    value={value('session_hours')}
                    onChange={(v) => edit('session_hours', v)}
                    disabled={frozen('session_hours')}
                    note={note('session_hours')}
                />
                <Text
                    label="Public URL"
                    type="url"
                    help="The https address people open Engram at, e.g. https://rips.example.org. Needed to turn sign-in on; http only for an address on the server itself, like http://localhost:8000."
                    value={value('public_url')}
                    onChange={(v) => edit('public_url', v)}
                    disabled={frozen('public_url')}
                    note={note('public_url')}
                />
                <Text
                    label="Trusted networks"
                    help="Direct connections from these networks skip sign-in, e.g. 192.168.1.0/24 for a media player. Never add your proxy’s network. No wider than /8 (IPv4) or /32 (IPv6). This computer always skips it."
                    value={value('trusted_networks')}
                    onChange={(v) => edit('trusted_networks', v)}
                    disabled={frozen('trusted_networks')}
                    note={note('trusted_networks')}
                />
                <OnOff
                    label="Media player links"
                    help="Open in player and Copy stream URL give links that play one track without signing in, for 12 hours. Anyone who has a link can play that track until it runs out."
                    checked={value('media_links') === 'true'}
                    onChange={(on) => edit('media_links', String(on))}
                    disabled={frozen('media_links')}
                    note={note('media_links')}
                />
                <RedirectUri uri={settings.redirect_uri} />
                <div className="flex flex-wrap items-center gap-2 px-3 py-2.5">
                    <button type="submit" className={buttonClass} disabled={readOnly || !changed || needsCode || save.isPending}>
                        {save.isPending ? 'Saving…' : 'Save'}
                    </button>
                    {changed && (
                        <button type="button" className="text-sm text-muted hover:text-ink" onClick={() => setDraft({})}>
                            Discard
                        </button>
                    )}
                    {save.isError && <CheckResult tone="bad">Not saved: {errorText(save.error)}</CheckResult>}
                    {save.isSuccess && !changed && <CheckResult tone="good">Saved</CheckResult>}
                </div>
            </form>

            {confirmOff && (
                <ConfirmDialog
                    title="Turn sign-in off?"
                    confirmLabel="Turn off"
                    busy={disable.isPending}
                    danger
                    onConfirm={() => disable.mutate()}
                    onCancel={() => setConfirmOff(false)}
                >
                    Everyone is signed out, and anyone who can reach Engram can use it.
                </ConfirmDialog>
            )}
        </section>
    );
}

function SetupCode({
    code,
    onChange,
    onAsk,
    asking,
    asked,
    askError,
}: {
    code: string;
    onChange: (value: string) => void;
    onAsk: () => void;
    asking: boolean;
    asked: string | undefined;
    askError: string | null;
}) {
    const id = useId();
    return (
        <div className={rowClass}>
            <label htmlFor={id} className={labelClass}>
                Setup code
            </label>
            <p id={`${id}-help`} className={helpClass}>
                So that only whoever runs the server can set up sign-in, saving and turning it on from this computer need
                a code from Engram’s log. Press Write code, then find “Sign-in setup code” in the log (for example{' '}
                <code className="font-mono">kubectl logs</code> or <code className="font-mono">docker logs</code>). It
                lasts 30 minutes.
            </p>
            <div className="flex flex-wrap items-center gap-2">
                <input
                    id={id}
                    value={code}
                    placeholder="XXXX-XXXX"
                    aria-describedby={`${id}-help`}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => onChange(event.target.value)}
                    className={`${inputClass} w-40 font-mono`}
                />
                <button type="button" className={buttonClass} disabled={asking} onClick={onAsk}>
                    {asking ? 'Writing…' : 'Write code to the log'}
                </button>
            </div>
            {asked && <CheckResult tone="good">{asked}</CheckResult>}
            {askError && <CheckResult tone="bad">{askError}</CheckResult>}
        </div>
    );
}

function Line({ tone, children }: { tone: 'good' | 'warn' | 'bad'; children: ReactNode }) {
    return (
        <div className="px-3 py-2">
            <CheckResult tone={tone}>{children}</CheckResult>
        </div>
    );
}

function TestOutcome({ result }: { result: AuthTestResult }) {
    if (!result.ok) {
        return (
            <Line tone="bad">
                {result.problems.join(' ')} {result.notes.join(' ')}
            </Line>
        );
    }
    const client = result.credentials === 'accepted' ? 'Client accepted.' : 'Client not checked; signing in will check it.';
    return (
        <Line tone={result.credentials === 'accepted' ? 'good' : 'warn'}>
            Provider found. {client} {result.notes.join(' ')}
        </Line>
    );
}

function Text({
    label,
    help,
    note,
    badge,
    type = 'text',
    unit,
    placeholder,
    value,
    onChange,
    disabled,
}: {
    label: string;
    help?: ReactNode;
    note?: ReactNode;
    badge?: string;
    type?: 'text' | 'url' | 'password' | 'number';
    unit?: string;
    placeholder?: string;
    value: string;
    onChange: (value: string) => void;
    disabled?: boolean;
}) {
    const id = useId();
    return (
        <div className={rowClass}>
            <div className="flex flex-wrap items-center gap-2">
                <label htmlFor={id} className={labelClass}>
                    {label}
                </label>
                {badge && (
                    <span
                        className={`rounded-sm border px-1.5 text-xs font-medium ${
                            badge === 'Set' ? 'border-good/40 text-good' : 'border-line text-muted'
                        }`}
                    >
                        {badge}
                    </span>
                )}
            </div>
            {help && (
                <p id={`${id}-help`} className={helpClass}>
                    {help}
                </p>
            )}
            <div className="flex items-center gap-2">
                <input
                    id={id}
                    type={type}
                    value={value}
                    placeholder={placeholder}
                    disabled={disabled}
                    aria-describedby={help ? `${id}-help` : undefined}
                    autoComplete={type === 'password' ? 'new-password' : 'off'}
                    spellCheck={false}
                    inputMode={type === 'number' ? 'numeric' : undefined}
                    onChange={(event) => onChange(event.target.value)}
                    className={`${inputClass} ${type === 'number' ? 'w-28' : 'flex-1'}`}
                />
                {unit && <span className="text-sm text-muted">{unit}</span>}
            </div>
            {note && <p className="text-xs text-faint">{note}</p>}
        </div>
    );
}

/** An on/off field of the form: saved with the rest, by Save. */
function OnOff({
    label,
    help,
    note,
    checked,
    onChange,
    disabled,
}: {
    label: string;
    help: ReactNode;
    note?: ReactNode;
    checked: boolean;
    onChange: (on: boolean) => void;
    disabled?: boolean;
}) {
    return (
        <Field.Root className={rowClass} data-setting="media_links" disabled={disabled}>
            <div className="flex items-start gap-3">
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <Field.Label className={labelClass}>{label}</Field.Label>
                    <Field.Description className={helpClass}>{help}</Field.Description>
                </div>
                <Switch.Root
                    checked={checked}
                    onCheckedChange={(next) => onChange(next)}
                    disabled={disabled}
                    data-testid="sign-in-media-links"
                    className="relative mt-0.5 inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full bg-line p-0.5 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface data-[checked]:bg-accent data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50"
                >
                    <Switch.Thumb className="size-5 rounded-full bg-white shadow transition-transform data-[checked]:translate-x-5" />
                </Switch.Root>
            </div>
            {note && <p className="text-xs text-faint">{note}</p>}
        </Field.Root>
    );
}

function RedirectUri({ uri }: { uri: string }) {
    const [copied, setCopied] = useState(false);
    const copy = async () => {
        try {
            await navigator.clipboard.writeText(uri);
            setCopied(true);
        } catch {
            setCopied(false);
        }
    };
    return (
        <div className={rowClass}>
            <span className={labelClass}>Redirect URI</span>
            <p className={helpClass}>Give this to the provider (in Authentik: the provider’s redirect URIs, strict).</p>
            <div className="flex flex-wrap items-center gap-2">
                <code className="min-w-0 flex-1 rounded-md border border-line bg-raised px-3 py-2 font-mono text-sm break-all" aria-label="Redirect URI">
                    {uri}
                </code>
                <button type="button" className={buttonClass} onClick={() => void copy()}>
                    {copied ? 'Copied' : 'Copy'}
                </button>
            </div>
        </div>
    );
}
