import { CommandButton } from '../commands/CommandButton';
import type { Command } from '../commands/types';
import { useCommands } from '../commands/useCommands';
import { useLiveConnection } from '../live/liveConnection';
import { useReach } from '../live/reach';

const WORDS = {
    'signed-out': { heading: 'Signed out', line: 'Reload to sign in again.' },
    unreachable: { heading: "Can't reach Engram", line: 'Retrying.' },
};

/**
 * Says so when the gateway sign-in has run out or the server can't be reached,
 * since the page otherwise looks alive from its cached copy. It never reloads
 * on its own: the user may be half-way through a review.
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

    if (reach === 'ok') return null;
    const words = WORDS[reach];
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
