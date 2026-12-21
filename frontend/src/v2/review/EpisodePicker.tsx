import { Combobox } from '@base-ui/react/combobox';
import type { Code } from './decisions';
import { matchesOption, type EpisodeOption } from './episodeOptions';

/**
 * What a TV track becomes, chosen by typing. "s1e3", "3" or part of the
 * episode's name narrows the season's list; Extra and Discard are always in
 * it. The box is as wide as its row, so long episode names stay readable.
 */
export function EpisodePicker({
    label,
    options,
    code,
    conflict,
    onChange,
}: {
    /** Accessible name, e.g. "Track #3". */
    label: string;
    options: EpisodeOption[];
    code: Code | null;
    /** Another track claims the same episode. */
    conflict: boolean;
    onChange: (code: Code) => void;
}) {
    const selected = options.find((o) => o.code.toUpperCase() === code?.toUpperCase()) ?? null;
    const tone = conflict ? 'ring-bad' : selected ? 'ring-line' : 'ring-warn/60';
    const discs = options.some((o) => o.disc);
    return (
        <Combobox.Root<EpisodeOption>
            items={options}
            value={selected}
            onValueChange={(option) => option && onChange(option.code)}
            itemToStringLabel={(option) => (option.disc ? `${option.label} · ${option.disc}` : option.label)}
            isItemEqualToValue={(a, b) => a.code === b.code}
            filter={(option, query) => matchesOption(option, query)}
            autoHighlight
        >
            <Combobox.Input
                aria-label={label}
                aria-invalid={conflict || undefined}
                // Typing replaces what is there, instead of adding to it.
                onFocus={(event) => event.currentTarget.select()}
                placeholder={discs ? 'Type an episode: s1e3, 3, d3 (number on the disc), or its name' : 'Type an episode: s1e3, 3, or its name'}
                className={`w-full rounded-md bg-raised px-3 py-2 text-base text-ink ring-1 placeholder:text-faint sm:text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${tone}`}
            />
            <Combobox.Portal>
                <Combobox.Positioner sideOffset={6} align="start" className="z-30">
                    <Combobox.Popup className="max-h-72 w-[var(--anchor-width)] max-w-[calc(100vw-1.5rem)] min-w-64 overflow-y-auto rounded-md bg-surface py-1 shadow-lg border border-line">
                        <Combobox.Empty className="px-3 py-2 text-sm text-muted">
                            Nothing matches. Try an episode number or part of the name.
                        </Combobox.Empty>
                        <Combobox.List>
                            {(option: EpisodeOption) => (
                                <Combobox.Item
                                    key={option.code}
                                    value={option}
                                    className={`cursor-default px-3 py-2 text-sm break-words data-[highlighted]:bg-raised data-[selected]:font-medium ${
                                        option.kind === 'discard'
                                            ? 'text-bad'
                                            : option.kind === 'extra'
                                              ? 'text-muted'
                                              : 'text-ink'
                                    }`}
                                >
                                    {option.label}
                                    {option.disc && (
                                        <span data-episode-disc className="ml-1.5 font-normal text-muted">
                                            · {option.disc}
                                        </span>
                                    )}
                                    {option.note && (
                                        <span
                                            data-episode-note
                                            className={`ml-1.5 font-normal ${option.note.startsWith('also') ? 'text-warn' : 'text-muted'}`}
                                        >
                                            ({option.note})
                                        </span>
                                    )}
                                </Combobox.Item>
                            )}
                        </Combobox.List>
                    </Combobox.Popup>
                </Combobox.Positioner>
            </Combobox.Portal>
        </Combobox.Root>
    );
}
