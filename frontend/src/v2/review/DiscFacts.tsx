import type { Job } from '../api/queries';
import { discFacts } from './discOrigin';

/** One line saying which disc this is, so discs of one show can be told apart while deciding them. */
export function DiscFacts({ job }: { job: Job }) {
    const facts = discFacts(job);
    return (
        <p
            aria-label="Which disc"
            data-disc-facts
            className="flex flex-wrap gap-x-3 gap-y-0.5 border-t border-line px-3 py-1.5 text-sm text-muted"
        >
            {facts.map((fact) => (
                <span key={fact.key} data-fact={fact.key} title={fact.full} className="min-w-0 break-all">
                    {fact.label} <span className="font-mono text-ink">{fact.value}</span>
                </span>
            ))}
        </p>
    );
}
