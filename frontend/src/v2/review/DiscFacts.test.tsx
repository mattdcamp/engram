import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { Job } from '../api/queries';
import { DiscFacts } from './DiscFacts';
import { discFacts, pathTail } from './discOrigin';

const job = (extra: Partial<Job>): Job =>
    ({
        id: 12,
        state: 'review_needed',
        content_type: 'tv',
        volume_label: 'SHOW_S2D3',
        drive_id: 'E:',
        total_titles: 6,
        ...extra,
    }) as Job;

describe('discFacts', () => {
    it('names the disc of the set, its DiscDB code, its label, the drive and the job', () => {
        const facts = discFacts(job({ disc_number: 3, discdb_disc_slug: 'S02D03' }));
        expect(facts.map((f) => [f.label, f.value])).toEqual([
            ['Disc', '3'],
            ['DiscDB', 'S02D03'],
            ['Label', 'SHOW_S2D3'],
            ['Drive', 'E:'],
            ['Job', '#12'],
        ]);
    });

    it('leaves out disc 1, which is only the default', () => {
        expect(discFacts(job({ disc_number: 1 })).map((f) => f.key)).not.toContain('disc');
    });

    it('shows the end of an import folder instead of a drive, with the whole path to hand', () => {
        const facts = discFacts(job({ drive_id: 'import', staging_path: 'D:\\Rips\\Show\\Season 2\\Disc 3' }));
        const source = facts.find((f) => f.key === 'source');
        expect(source).toEqual({ key: 'source', label: 'From', value: '…/Season 2/Disc 3', full: 'D:\\Rips\\Show\\Season 2\\Disc 3' });
        expect(facts.map((f) => f.key)).not.toContain('drive');
    });

    it('says no drive for a retry from staging', () => {
        expect(discFacts(job({ drive_id: 'staging' })).map((f) => f.key)).toEqual(['label', 'job']);
    });
});

describe('pathTail', () => {
    it('keeps a short path whole', () => {
        expect(pathTail('/imports/Disc 3')).toBe('imports/Disc 3');
    });
});

describe('DiscFacts', () => {
    it('draws one line of the facts', () => {
        render(<DiscFacts job={job({ disc_number: 2 })} />);
        const line = screen.getByLabelText('Which disc');
        expect(line).toHaveTextContent('Disc 2');
        expect(line).toHaveTextContent('Label SHOW_S2D3');
        expect(line).toHaveTextContent('Job #12');
    });
});
