import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
    advanceMutation,
    cancelMutation,
    discSummariesKey,
    ejectMutation,
    reripTrackMutation,
    retryMutation,
    skipTrackMutation,
    startMutation,
    unskipTrackMutation,
    type LiveTitle,
} from '../api/dashboard';
import { errorText, jobKey, jobsKey, titlesKey, type Job } from '../api/queries';
import type { Command } from '../commands/types';
import { jobName } from '../format';
import type { Confirmation } from './ConfirmDialog';
import { canSkip, canUnskip, inLibrary, isPhysical, isRipHeld, promptKind, promptLabel, READING, rerippable } from './discPhase';

export interface Outcome {
    tone: 'good' | 'warn' | 'bad';
    text: string;
}

const WORKING = new Set(['identifying', 'backing_up', 'ripping', 'matching', 'organizing']);
const FINISHED = new Set(['completed', 'failed']);
/** Where the server takes an identity answer (set-name, re-identify): not while identifying, which would race a second rip. */
export const IDENTITY_STATES = new Set(['ripping', 'review_needed']);

/** Which identity dialog is open on a card: the disc's own question, or "Wrong title?". */
export type IdentityMode = 'prompt' | 'wrong-title';

/**
 * A disc's actions as commands, each with its confirmation (where it can't be
 * taken back) and an outcome line saying what happened, with the server's
 * reason when it refused.
 */
export function useDiscActions(job: Job, titles: LiveTitle[] | undefined, recovery: { can_retry?: unknown; reason?: unknown } | undefined) {
    const queryClient = useQueryClient();
    const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
    const [outcome, setOutcome] = useState<Outcome | null>(null);
    const [identity, setIdentity] = useState<IdentityMode | null>(null);
    const name = jobName(job);
    const path = { job_id: job.id };

    const refresh = () => {
        void queryClient.invalidateQueries({ queryKey: jobsKey() });
        void queryClient.invalidateQueries({ queryKey: jobKey(job.id) });
        void queryClient.invalidateQueries({ queryKey: titlesKey(job.id) });
        void queryClient.invalidateQueries({ queryKey: discSummariesKey() });
    };
    const failed = (what: string) => (error: unknown) => {
        setOutcome({ tone: 'bad', text: `${what}: ${errorText(error)}` });
        refresh();
    };

    const cancel = useMutation({
        ...cancelMutation(),
        onSuccess: () => {
            setOutcome({ tone: 'good', text: 'Cancelled. Anything already ripped is deleted from staging.' });
            refresh();
        },
        onError: failed('Could not cancel'),
    });
    const eject = useMutation({
        ...ejectMutation(),
        onSuccess: (data) => {
            const result = data as { ejected?: boolean; action?: string };
            setOutcome(
                result.ejected === false
                    ? { tone: 'warn', text: "Ripping stopped, but the drive wouldn't open. Take the disc out by hand." }
                    : result.action === 'job_cancelled'
                      ? { tone: 'good', text: 'Disc ejected. Nothing had been ripped yet, so the disc was cancelled.' }
                      : { tone: 'good', text: 'Disc ejected. Finished tracks keep going; the rest wait in review.' },
            );
            refresh();
        },
        onError: failed('Could not eject'),
    });
    const advance = useMutation({
        ...advanceMutation(),
        onSuccess: () => {
            setOutcome({ tone: 'good', text: 'Moved on to the next step.' });
            refresh();
        },
        onError: failed('Could not move it on'),
    });
    const start = useMutation({
        ...startMutation(),
        onSuccess: () => {
            setOutcome({ tone: 'good', text: 'Rip started.' });
            refresh();
        },
        onError: failed('Could not start the rip'),
    });
    const retry = useMutation({
        ...retryMutation(),
        onSuccess: (data) => {
            const newId = (data as { job_id?: number }).job_id;
            setOutcome({ tone: 'good', text: newId ? `Trying again from the ripped files as disc #${newId}.` : 'Trying again from the ripped files.' });
            refresh();
        },
        onError: failed('Could not try again'),
    });

    const working = WORKING.has(job.state);
    const pending = titles?.filter((t) => t.state === 'pending').length ?? 0;
    const canRetry = job.state === 'failed' && recovery?.can_retry === true;
    const prompt = promptKind(job);

    const commands = {
        cancel: {
            id: `disc.cancel.${job.id}`,
            name: `Cancel ${name}`,
            section: 'Discs',
            enabled: !FINISHED.has(job.state),
            busy: cancel.isPending,
            perform: () =>
                setConfirmation({
                    title: 'Cancel this disc?',
                    body: `${name}: Engram stops working on it, and any files already ripped are deleted from staging.`,
                    confirm: 'Cancel disc',
                    keep: 'Keep going',
                    danger: true,
                    onConfirm: () => cancel.mutate({ path }),
                }),
        },
        eject: {
            id: `disc.eject.${job.id}`,
            name: `Eject ${name} and keep finished tracks`,
            section: 'Discs',
            enabled: READING.has(job.state) && isPhysical(job),
            busy: eject.isPending,
            perform: () =>
                setConfirmation({
                    title: 'Eject the disc?',
                    body: 'Ripping stops and the disc comes out. Finished tracks keep going; the rest wait in review so you can re-rip them after cleaning the disc.',
                    confirm: 'Eject',
                    keep: 'Keep ripping',
                    onConfirm: () => eject.mutate({ path }),
                }),
        },
        force: {
            id: `disc.force.${job.id}`,
            name: `Force ${name} to its next step`,
            section: 'Discs',
            enabled: working,
            busy: advance.isPending,
            perform: () =>
                setConfirmation({
                    title: 'Force the next step?',
                    body: 'Tracks still ripping or matching go to review (or fail if no file was made), and anything already matched is added to the library.',
                    confirm: 'Force next step',
                    keep: 'Wait',
                    onConfirm: () => advance.mutate({ path }),
                }),
        },
        start: {
            id: `disc.start.${job.id}`,
            name: pending ? `Start the rip of ${name}` : 'Nothing to rip: un-skip a track',
            section: 'Discs',
            // Only a held rip starts from here; a disc with a question about its title starts from review.
            enabled: isRipHeld(job, titles) && pending > 0,
            busy: start.isPending,
            perform: () => start.mutate({ path }),
        },
        retry: {
            id: `disc.retry.${job.id}`,
            name: `Try ${name} again from the ripped files`,
            section: 'Discs',
            enabled: canRetry,
            busy: retry.isPending,
            perform: () =>
                setConfirmation({
                    title: 'Try again from the ripped files?',
                    body: "The files this disc already ripped go through import as a new job with the same title and season. The disc isn't needed, and this failed job stays in History.",
                    confirm: 'Try again',
                    keep: 'Not now',
                    onConfirm: () => retry.mutate({ path }),
                }),
        },
        answer: {
            id: `disc.answer.${job.id}`,
            name: prompt ? `${promptLabel(prompt)}: ${name}` : `Answer for ${name}`,
            section: 'Discs',
            keywords: 'identity name season title',
            // A disc in review answers on its review page; this is for one that keeps ripping meanwhile.
            enabled: job.state === 'ripping' && prompt !== null,
            perform: () => setIdentity('prompt'),
        },
        wrongTitle: {
            id: `disc.wrong-title.${job.id}`,
            name: `Wrong title? Identify ${name} again`,
            section: 'Discs',
            keywords: 're-identify title show movie',
            enabled: job.state === 'ripping' && prompt === null,
            perform: () => setIdentity('wrong-title'),
        },
    } satisfies Record<string, Command>;

    return {
        commands,
        /** The open identity dialog, while the server still takes an answer. */
        identity: identity && IDENTITY_STATES.has(job.state) ? identity : null,
        closeIdentity: () => setIdentity(null),
        identitySaved: () => {
            setOutcome({ tone: 'good', text: 'Saved. Engram is looking at the disc again; the rip carries on.' });
            refresh();
        },
        confirmation,
        closeConfirmation: () => setConfirmation(null),
        outcome,
        report: setOutcome,
        refresh,
    };
}

/** A track's actions: skip or un-skip before it rips, re-rip after a damaged read. */
export function useTrackActions(
    job: Job,
    title: LiveTitle,
    report: (outcome: Outcome) => void,
    refresh: () => void,
    label: string,
    beforeRip = true,
) {
    const path = { job_id: job.id, title_id: title.id };
    const Label = label.charAt(0).toUpperCase() + label.slice(1);
    const done = (text: string) => () => {
        report({ tone: 'good', text });
        refresh();
    };
    const failed = (what: string) => (error: unknown) => {
        report({ tone: 'bad', text: `${what}: ${errorText(error)}` });
        refresh();
    };
    const skip = useMutation({ ...skipTrackMutation(), onSuccess: done(`${Label} will not be ripped.`), onError: failed(`Could not skip ${label}`) });
    const inLib = inLibrary(title) !== null;
    const unskip = useMutation({
        ...unskipTrackMutation(),
        onSuccess: done(`${Label} will be ripped.`),
        onError: failed(inLib ? `Could not rip ${label} anyway` : `Could not un-skip ${label}`),
    });
    const rerip = useMutation({ ...reripTrackMutation(), onSuccess: done(`Ripping ${label} again.`), onError: failed(`Could not re-rip ${label}`) });
    return {
        skip: {
            id: `track.skip.${title.id}`,
            name: `Skip ${label}`,
            section: 'Tracks',
            enabled: canSkip(job, title),
            busy: skip.isPending,
            perform: () => skip.mutate({ path }),
        },
        unskip: {
            id: `track.unskip.${title.id}`,
            name: inLib ? `Rip ${label} anyway` : `Un-skip ${label}`,
            section: 'Tracks',
            keywords: inLib ? 'already in library un-skip' : undefined,
            enabled: canUnskip(job, title, beforeRip),
            busy: unskip.isPending,
            perform: () => unskip.mutate({ path }),
        },
        rerip: {
            id: `track.rerip.${title.id}`,
            name: `Re-rip ${label}`,
            section: 'Tracks',
            keywords: 'damaged read again',
            enabled: !FINISHED.has(job.state) && rerippable(title) !== null && isPhysical(job),
            busy: rerip.isPending,
            perform: () => rerip.mutate({ path }),
        },
    } satisfies Record<string, Command>;
}
