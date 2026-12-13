import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { meQuery, signOut } from '../api/auth';
import { errorText } from '../api/queries';
import { CommandButton } from '../commands/CommandButton';
import type { Command } from '../commands/types';
import { useCommands } from '../commands/useCommands';

const ACCESS_WORDS: Record<string, string> = {
    loopback: 'This computer',
    'trusted-network': 'Trusted network',
};

/**
 * Who is signed in, and Sign out, when Engram's own sign-in is on. Shows
 * nothing when it is off (a gateway in front may still sign people in; this
 * page can't see that). Someone let in by address (this computer, a trusted
 * network) has no session, so there is nothing to sign out of.
 */
export function UserMenu() {
    const { data: me } = useQuery(meQuery());
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const user = me?.enabled ? me.user : null;

    const leave = async (everywhere: boolean) => {
        setBusy(true);
        setError(null);
        try {
            window.location.assign(await signOut(everywhere));
        } catch (e) {
            setError(errorText(e));
            setBusy(false);
        }
    };
    const signOutHere: Command = {
        id: 'auth.sign-out',
        name: 'Sign out',
        section: 'Engram',
        keywords: 'log out logout leave',
        enabled: Boolean(user),
        busy,
        perform: () => void leave(false),
    };
    const signOutEverywhere: Command = {
        id: 'auth.sign-out-everywhere',
        name: 'Sign out everywhere',
        section: 'Engram',
        keywords: 'log out logout provider authentik single sign-on',
        enabled: Boolean(user && me?.provider_logout),
        busy,
        perform: () => void leave(true),
    };
    useCommands([signOutHere, signOutEverywhere]);

    if (!me?.enabled) return null;
    if (!user) {
        const words = ACCESS_WORDS[me.access];
        return words ? <span className="text-xs text-faint">{words}</span> : null;
    }
    return (
        <div aria-label="Signed in" role="group" className="flex min-w-0 items-center gap-1 text-sm">
            <span className="max-w-[12rem] truncate text-muted" title={user.email || user.name}>
                {user.name}
            </span>
            <CommandButton command={signOutHere} look="plain" className="px-2 py-1" />
            {me.provider_logout && <CommandButton command={signOutEverywhere} look="plain" className="hidden px-2 py-1 sm:inline-block" />}
            {error && (
                <span role="alert" className="text-xs text-bad">
                    {error}
                </span>
            )}
        </div>
    );
}
