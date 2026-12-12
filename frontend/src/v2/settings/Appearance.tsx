import { useId } from 'react';
import { THEMES, useTheme } from '../ui/theme';
import { Group } from './fields';

/** How v2 looks. Saved on the server, so every device of the install gets the same choice. */
export function AppearanceSection() {
    const [theme, setTheme] = useTheme();
    const name = useId();
    return (
        <Group title="Theme" help="Applies to this interface on every device.">
            <div role="radiogroup" aria-label="Theme" className="flex flex-col divide-y divide-line" data-setting="appearance.theme">
                {THEMES.map((choice) => (
                    <label key={choice.value} className="flex cursor-pointer items-start gap-3 px-3 py-2.5">
                        <input
                            type="radio"
                            name={name}
                            value={choice.value}
                            checked={theme === choice.value}
                            onChange={() => setTheme(choice.value)}
                            className="mt-1 size-4 accent-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                        />
                        <span className="flex flex-col">
                            <span className="text-sm font-medium text-ink">{choice.label}</span>
                            <span className="text-sm text-muted">{choice.help}</span>
                        </span>
                    </label>
                ))}
            </div>
        </Group>
    );
}
