import { useEffect, useState } from 'react';
import { CommandButton } from '../commands/CommandButton';
import type { Command } from '../commands/types';
import { useCommands } from '../commands/useCommands';
import { useLiveConnection } from '../live/liveConnection';
import { claimSignInReload, useReach } from '../live/reach';

const WORDS = {
    'signed-out': { heading: 'Signed out', line: 'Reload to sign in again.' },
    reloading: { heading: 'Signed out', line: 'Reloading to sign in.' },
    unreachable: { heading: "Can't reach Engram", line: 'Retrying.' },
};

/**
 * Says so when the sign-in (a gateway's, or Engram's own) has run out or the
 * server can't be reached, since the page otherwise looks alive from its cached
 * copy. A lost sign-in reloads the page by itself, once, which sends the
 * browser through the sign-in and back to the same address (the gateway does
 * that, or Engram's server for a page load without a session); if that was tried a moment
 * ago and it is still signed out, the notice stays with a Reload button
 * instead. An unreachable server never reloads: the page would only go blank.
 */
export function SessionNotice() {
    const { connected } = useLiveConnection();
    const reach = useReach(connected);
    const reload: Command = {
        id: 'app.reload',
        name: 'Reload',
        section: 'Engram',
        keywords: 'refresh sign in login',
        enabled: reach !== 'ok',
        perform: () => window.location.reload(),
    };
    useCommands([reload]);

    const [reloading, setReloading] = useState(false);
    useEffect(() => {
        if (reach !== 'signed-out' || !claimSignInReload()) return;
        setReloading(true);
        window.location.reload();
    }, [reach]);

    if (reach === 'ok') return null;
    const words = WORDS[reloading ? 'reloading' : reach];
    return (
        <div role="alert" className="mx-auto mb-4 flex max-w-3xl items-center gap-3 rounded-md border border-warn/40 bg-warn/10 px-3 py-1.5 text-sm text-warn">
            <div className="flex min-w-0 flex-1 flex-wrap gap-x-2 break-words">
                <h2 className="font-medium">{words.heading}</h2>
                <p>{words.line}</p>
            </div>
            <CommandButton command={reload} look="quiet" className="py-1" />
        </div>
    );
}
