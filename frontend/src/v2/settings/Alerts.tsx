/**
 * "Alerts", below the sections beside "Install as an app": turn on alerts on
 * this device, the devices that get them (Send a test, Rename, Remove), and
 * which events send one. Off by default; nothing is registered in the browser
 * until "Turn on alerts on this device" is pressed.
 */
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import {
    pushDevicesKey,
    pushDevicesQuery,
    pushStateKey,
    removeDevice,
    renameDevice,
    saveDevice,
    startPush,
    testDevice,
    type PushDevice,
} from '../api/push';
import { errorText } from '../api/queries';
import { configKey, configQuery } from '../api/settings';
import { CommandButton } from '../commands/CommandButton';
import { blockedHelp, currentEndpointTag, pushSupport, subscribeThisDevice, unsubscribeThisDevice, type PushSupport } from '../ui/push';
import { CheckResult, inputClass } from './fields';
import { AlertSwitches } from './sections';

const SUPPORT_TEXT: Record<Exclude<PushSupport, 'ready' | 'denied'>, string> = {
    unsupported: 'This browser can’t show alerts. Try Chrome, Edge, Firefox or Safari, on a page served over https.',
    'ios-install':
        'On iPhone and iPad, alerts work only in the app on the Home Screen. Tap Share, then Add to Home Screen, and turn alerts on from there.',
};

export function Alerts() {
    const queryClient = useQueryClient();
    const { data: config } = useSuspenseQuery(configQuery());
    const devicesQuery = useQuery(pushDevicesQuery());
    const devices: PushDevice[] = Array.isArray(devicesQuery.data) ? devicesQuery.data : [];
    const [support, setSupport] = useState<PushSupport>(() => pushSupport());
    // This browser's subscription tag: undefined while looking, null for none.
    const [thisTag, setThisTag] = useState<string | null | undefined>(undefined);

    useEffect(() => {
        if (support === 'unsupported' || support === 'ios-install') {
            setThisTag(null);
            return;
        }
        let live = true;
        currentEndpointTag()
            .then((tag) => live && setThisTag(tag))
            .catch(() => live && setThisTag(null));
        return () => {
            live = false;
        };
    }, [support]);

    // Coming back from the system's or the browser's settings: look again, so
    // an undone block shows without a reload.
    useEffect(() => {
        const look = () => setSupport(pushSupport());
        document.addEventListener('visibilitychange', look);
        window.addEventListener('focus', look);
        return () => {
            document.removeEventListener('visibilitychange', look);
            window.removeEventListener('focus', look);
        };
    }, []);

    const refresh = () => {
        void queryClient.invalidateQueries({ queryKey: pushDevicesKey() });
        void queryClient.invalidateQueries({ queryKey: pushStateKey() });
        void queryClient.invalidateQueries({ queryKey: configKey() });
    };

    const turnOn = useMutation({
        mutationFn: async () => {
            // Permission first, while the tap still counts as one; then the key and the subscription.
            const permission = await window.Notification.requestPermission();
            if (permission !== 'granted') {
                setSupport(pushSupport());
                throw new Error(permission === 'denied' ? 'Notifications are blocked for this site.' : 'Notifications were not allowed.');
            }
            const state = await startPush();
            if (!state?.public_key) throw new Error('The server has no key to subscribe with.');
            const subscription = await subscribeThisDevice(state.public_key);
            return saveDevice(subscription);
        },
        onSuccess: (device) => {
            if (device) setThisTag(device.endpoint_tag);
            refresh();
        },
    });

    const mine = devices.find((d) => thisTag && d.endpoint_tag === thisTag);
    const anyDevices = devices.length > 0;

    return (
        <section id="alerts" aria-label="Alerts" className="scroll-mt-20 flex flex-col gap-3 rounded-lg border border-line px-3 py-2 text-sm">
            <div>
                <h2 className="font-medium">Alerts</h2>
                <p className="mt-1 text-muted text-pretty">
                    A notification when a disc needs you, is added to the library or fails, with Engram closed.
                </p>
            </div>

            {support === 'denied' ? (
                <div className="flex flex-col gap-1.5" role="note">
                    <p className="text-warn">Notifications are blocked for Engram on this device.</p>
                    <p className="text-muted text-pretty">{blockedHelp()}</p>
                    <div>
                        <CommandButton
                            command={{ id: 'alerts.check-again', name: 'Check again', perform: () => setSupport(pushSupport()) }}
                            className="py-1"
                        />
                    </div>
                </div>
            ) : support !== 'ready' ? (
                <p className="text-muted text-pretty" role="note">
                    {SUPPORT_TEXT[support]}
                </p>
            ) : mine ? (
                <p className="text-good">This device gets alerts.</p>
            ) : (
                <div className="flex flex-col gap-1.5">
                    <div>
                        <CommandButton
                            look="primary"
                            command={{
                                id: 'alerts.this-device',
                                name: 'Turn on alerts on this device',
                                busy: turnOn.isPending,
                                perform: () => turnOn.mutate(),
                            }}
                        />
                    </div>
                    <p className="text-xs text-faint">The browser asks for permission to show notifications.</p>
                    {turnOn.isError && <CheckResult tone="bad">Not turned on: {errorText(turnOn.error)}</CheckResult>}
                </div>
            )}

            {anyDevices && !config.push_enabled && (
                <p className="text-warn" role="status">
                    Alerts are off: nothing is sent to any device.
                </p>
            )}

            {anyDevices && (
                <ul aria-label="Devices" className="divide-y divide-line rounded-lg border border-line bg-surface">
                    {devices.map((device) => (
                        <DeviceRow
                            key={device.id}
                            device={device}
                            isThis={device === mine}
                            onChanged={refresh}
                            onRemovedThis={() => setThisTag(null)}
                        />
                    ))}
                </ul>
            )}

            {(anyDevices || config.push_enabled) && <AlertSwitches />}
        </section>
    );
}

function DeviceRow({
    device,
    isThis,
    onChanged,
    onRemovedThis,
}: {
    device: PushDevice;
    isThis: boolean;
    onChanged: () => void;
    onRemovedThis: () => void;
}) {
    const [draft, setDraft] = useState<string | null>(null);
    const test = useMutation({ mutationFn: () => testDevice(device.id), onSuccess: (result) => result?.removed && onChanged() });
    const rename = useMutation({
        mutationFn: (label: string) => renameDevice(device.id, label),
        onSuccess: () => {
            setDraft(null);
            onChanged();
        },
    });
    const remove = useMutation({
        mutationFn: async () => {
            try {
                await removeDevice(device.id);
            } finally {
                // This browser: its subscription and the service worker go too, whatever the server said.
                if (isThis) await unsubscribeThisDevice();
            }
        },
        onSuccess: () => {
            if (isThis) onRemovedThis();
            onChanged();
        },
    });

    return (
        <li className="flex flex-col gap-1.5 px-3 py-2.5" data-device={device.id}>
            <div className="flex flex-wrap items-center justify-between gap-2">
                {draft === null ? (
                    <div className="min-w-0">
                        <p className="font-medium text-ink">
                            {device.label}
                            {isThis && <span className="ml-2 rounded-sm border border-line px-1 text-xs text-muted">This device</span>}
                        </p>
                        <p className="text-xs text-faint">
                            {device.service}
                            {device.consecutive_failures > 0 ? ` · not reached the last ${device.consecutive_failures} time${device.consecutive_failures === 1 ? '' : 's'}` : ''}
                        </p>
                    </div>
                ) : (
                    <form
                        className="flex min-w-0 flex-1 gap-2"
                        onSubmit={(event) => {
                            event.preventDefault();
                            rename.mutate(draft);
                        }}
                    >
                        <input
                            aria-label="Device name"
                            value={draft}
                            maxLength={60}
                            autoFocus
                            onChange={(event) => setDraft(event.target.value)}
                            onKeyDown={(event) => event.key === 'Escape' && setDraft(null)}
                            className={`${inputClass} flex-1`}
                        />
                        <button type="submit" className="rounded-md border border-line bg-surface px-3 py-1.5 text-sm font-medium text-ink hover:bg-raised">
                            Save
                        </button>
                    </form>
                )}
                {draft === null && (
                    <div className="flex flex-wrap gap-1.5">
                        <CommandButton
                            command={{ id: `alerts.test.${device.id}`, name: 'Send a test', busy: test.isPending, perform: () => test.mutate() }}
                        />
                        <CommandButton look="plain" command={{ id: `alerts.rename.${device.id}`, name: 'Rename', perform: () => setDraft(device.label) }} />
                        <CommandButton
                            look="danger"
                            command={{ id: `alerts.remove.${device.id}`, name: 'Remove', busy: remove.isPending, perform: () => remove.mutate() }}
                        />
                    </div>
                )}
            </div>
            {test.isSuccess && test.data && <CheckResult tone={test.data.sent ? 'good' : 'bad'}>{test.data.message}</CheckResult>}
            {test.isError && <CheckResult tone="bad">Not sent: {errorText(test.error)}</CheckResult>}
            {rename.isError && <CheckResult tone="bad">Not renamed: {errorText(rename.error)}</CheckResult>}
            {remove.isError && <CheckResult tone="bad">Not removed: {errorText(remove.error)}</CheckResult>}
        </li>
    );
}
