import { Combobox } from '@base-ui/react/combobox';
import { useId } from 'react';
import type { RosterEpisode } from '../api/queries';
import { FOCUS } from './styles';
import { episodeMatches } from './describe';

const label = (episode: RosterEpisode) => (episode.name ? `${episode.episode_code} · ${episode.name}` : episode.episode_code);

/** Type-ahead over a season's episodes: "s1e3", "3" or part of the name. */
export function EpisodeCombobox({
    episodes,
    value,
    onChange,
}: {
    episodes: RosterEpisode[];
    value: RosterEpisode | null;
    onChange: (episode: RosterEpisode | null) => void;
}) {
    const id = useId();
    return (
        <Combobox.Root
            items={episodes}
            value={value}
            onValueChange={(next) => onChange((next as RosterEpisode | null) ?? null)}
            itemToStringLabel={(episode: RosterEpisode) => label(episode)}
            isItemEqualToValue={(a: RosterEpisode, b: RosterEpisode) => a.episode_code === b.episode_code}
            filter={(episode: RosterEpisode, query: string) => episodeMatches(query, episode)}
            autoHighlight
        >
            <label htmlFor={id} className="block text-sm font-medium">
                Episode
            </label>
            <Combobox.Input
                id={id}
                placeholder="s1e3, 3, or part of the name"
                className={`mt-1.5 block w-full rounded-md border border-line bg-raised px-3 py-2 text-base text-ink sm:text-sm placeholder:text-faint ${FOCUS}`}
            />
            <Combobox.Portal>
                <Combobox.Positioner sideOffset={4} className="z-50 outline-none">
                    <Combobox.Popup className="w-[var(--anchor-width)] max-w-[var(--available-width)] overflow-hidden rounded-md bg-surface text-ink shadow-lg border border-line">
                        <Combobox.Empty>
                            <p className="px-3 py-1.5 text-sm text-muted">No episode matches.</p>
                        </Combobox.Empty>
                        <Combobox.List className="max-h-[min(20rem,var(--available-height))] overflow-y-auto overscroll-contain py-1">
                            {(episode: RosterEpisode) => (
                                <Combobox.Item
                                    key={episode.episode_code}
                                    value={episode}
                                    className="flex cursor-default gap-2 px-3 py-2 text-sm outline-none select-none data-highlighted:bg-raised"
                                >
                                    <span className="shrink-0 font-medium tabular-nums">{episode.episode_code}</span>
                                    <span className="min-w-0 break-words text-muted">{episode.name}</span>
                                </Combobox.Item>
                            )}
                        </Combobox.List>
                    </Combobox.Popup>
                </Combobox.Positioner>
            </Combobox.Portal>
        </Combobox.Root>
    );
}
