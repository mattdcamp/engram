import { Tabs } from '@base-ui/react/tabs';
import type { ComponentType } from 'react';
import { usePreference } from '../api/preferences';
import { Alerts } from '../settings/Alerts';
import { AppearanceSection } from '../settings/Appearance';
import { SignInSection } from '../settings/SignIn';
import { InstallApp } from '../settings/InstallApp';
import { RestartSection } from '../settings/Restart';
import {
    AiSection,
    FoldersSection,
    JellyfinSection,
    MatchingSection,
    MetadataSection,
    NamingSection,
    NotificationsSection,
    ReviewSection,
    RippingSection,
    ToolsSection,
} from '../settings/sections';

/** Discord, then alerts on this device: both answer "tell me when a disc…". */
function NotificationsAndAlerts() {
    return (
        <>
            <NotificationsSection />
            <Alerts />
        </>
    );
}

const SECTIONS: { id: string; label: string; Body: ComponentType }[] = [
    { id: 'ripping', label: 'Ripping', Body: RippingSection },
    { id: 'review', label: 'Review', Body: ReviewSection },
    { id: 'naming', label: 'Naming', Body: NamingSection },
    { id: 'folders', label: 'Folders', Body: FoldersSection },
    { id: 'matching', label: 'Matching', Body: MatchingSection },
    { id: 'ai', label: 'AI', Body: AiSection },
    { id: 'metadata', label: 'Metadata', Body: MetadataSection },
    { id: 'tools', label: 'Tools', Body: ToolsSection },
    { id: 'notifications', label: 'Notifications', Body: NotificationsAndAlerts },
    { id: 'sign-in', label: 'Sign-in', Body: SignInSection },
    { id: 'jellyfin', label: 'Jellyfin', Body: JellyfinSection },
    { id: 'appearance', label: 'Appearance', Body: AppearanceSection },
];

const STILL_IN_V1 = [
    'Updates, restart and what’s new',
    'Export and import settings',
    'Fingerprint network: contributing, server, “forget me”, library seeding',
    'TheDiscDB contributions and the Contribute page',
    'Access from other devices (LAN) and its QR code',
    'Discord message templates',
    'Phase timeouts for stuck discs',
    'Bug reports',
    'First-run setup',
];

/** Every setting, in sections. Each one saves on its own as it changes. */
export function Settings() {
    // Which section was open last, remembered on the server for every device.
    const [section, setSection] = usePreference<string>('settings.last_section', 'ripping');
    const active = SECTIONS.some((s) => s.id === section) ? section : 'ripping';

    return (
        <div className="flex flex-col gap-5">
            <div>
                <h1 className="text-xl font-semibold">Settings</h1>
                <p className="mt-1 text-sm text-muted">Changes save as you make them.</p>
            </div>
            <Tabs.Root value={active} onValueChange={(value) => setSection(String(value))} className="flex flex-col gap-4">
                <Tabs.List aria-label="Settings sections" className="flex flex-wrap gap-0.5 border-b border-line pb-1">
                    {SECTIONS.map(({ id, label }) => (
                        <Tabs.Tab
                            key={id}
                            value={id}
                            className="rounded-md px-2.5 py-1 text-sm text-muted hover:bg-raised hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-accent data-[active]:bg-raised data-[active]:font-medium data-[active]:text-ink data-[active]:shadow-[inset_0_-2px_0_var(--color-accent)]"
                        >
                            {label}
                        </Tabs.Tab>
                    ))}
                </Tabs.List>
                {SECTIONS.map(({ id, Body }) => (
                    <Tabs.Panel key={id} value={id} className="flex flex-col gap-5 focus:outline-none">
                        <Body />
                    </Tabs.Panel>
                ))}
            </Tabs.Root>
            <RestartSection />
            <InstallApp />
            <section aria-label="Only in the old interface" className="rounded-lg border border-line px-3 py-2 text-sm">
                <h2 className="font-medium">Only in the old interface</h2>
                <ul className="mt-2 list-disc space-y-1 pl-5 text-muted">
                    {STILL_IN_V1.map((item) => (
                        <li key={item}>{item}</li>
                    ))}
                </ul>
                <a href="/v1" className="mt-2 inline-block font-medium text-accent hover:underline">
                    Open the old interface
                </a>
            </section>
        </div>
    );
}
