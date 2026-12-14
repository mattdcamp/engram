import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { Job } from '../api/queries';
import { configQuery } from '../api/settings';
import type { Command } from '../commands/types';
import { jobName } from '../format';
import { discEpisodesLabel } from './discEpisodes';

const FINISHED = new Set(['completed', 'failed']);

/**
 * "Episodes on disc" for a TV disc that hasn't finished (the server refuses
 * a finished one or a movie), shown only with the `disc_episode_entry` setting.
 */
export function useDiscEpisodes(job: Job) {
    const { data: config } = useQuery(configQuery());
    const [open, setOpen] = useState(false);
    const available = config?.disc_episode_entry === true && job.content_type === 'tv' && !FINISHED.has(job.state);
    const value = discEpisodesLabel(job.disc_episodes_json, job.detected_season);
    const command: Command = {
        id: `disc.episodes.${job.id}`,
        // Starts with the button's own words, so the visible label is in the accessible name.
        name: `Episodes on disc: ${value ?? 'not set'}, ${jobName(job)}`,
        section: 'Discs',
        keywords: 'season first last episode range printed',
        enabled: available,
        perform: () => setOpen(true),
    };
    return { command, value, open: open && available, setOpen };
}
