import { CommandButton } from '../commands/CommandButton';
import { promptInstall, useInstallOffer } from '../ui/install';

/**
 * "Install as an app", below the sections: an Install button where the browser
 * offers one, the steps on an iPhone or iPad, nothing when running as the app
 * or when the browser can't install it.
 */
export function InstallApp() {
    const offer = useInstallOffer();
    if (offer !== 'prompt' && offer !== 'ios') return null;
    return (
        <section id="install" aria-label="Install as an app" className="scroll-mt-20 rounded-lg border border-line px-3 py-2 text-sm">
            <h2 className="font-medium">Install as an app</h2>
            {offer === 'prompt' ? (
                <div className="mt-1 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                    <p className="text-muted">Its own window and icon, on the home screen or desktop.</p>
                    <CommandButton
                        command={{ id: 'app.install.settings', name: 'Install', perform: () => void promptInstall() }}
                        className="py-1"
                    />
                </div>
            ) : (
                <p className="mt-1 text-muted">Tap Share, then Add to Home Screen.</p>
            )}
        </section>
    );
}
