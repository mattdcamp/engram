import type { ReactNode } from 'react';
import { useDisplayPreference } from '../app/hooks/useDisplayPreference';
import type { DisplayPreference } from '../app/hooks/useDisplayPreference';

interface Props {
    name: DisplayPreference;
    title: string;
    children: ReactNode;
}

/**
 * Checkbox for a per-browser display preference. Like BackgroundEffectsSetting
 * it reads and writes localStorage through its hook, takes effect at once, and
 * never goes through the settings page's save.
 */
export default function DisplayPreferenceSetting({ name, title, children }: Props) {
    const [enabled, setEnabled] = useDisplayPreference(name);

    return (
        <div className="form-group checkbox-group">
            <label className="checkbox-label">
                <input
                    type="checkbox"
                    checked={enabled}
                    onChange={(e) => setEnabled(e.target.checked)}
                />
                <span className="checkbox-text">
                    <strong>{title}</strong>
                    <span className="checkbox-hint">{children}</span>
                </span>
            </label>
        </div>
    );
}
