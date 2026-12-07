import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { InspectorPlacement, ReviewActions } from './phoneLayout';

describe('ReviewActions', () => {
    it('renders in place in the wide layout', () => {
        render(
            <div data-testid="header">
                <ReviewActions host={undefined}>
                    <button>Save</button>
                </ReviewActions>
            </div>,
        );
        expect(screen.getByTestId('header')).toContainElement(screen.getByRole('button', { name: 'Save' }));
    });

    it('renders into the docked bar in the phone layout', () => {
        const bar = document.createElement('div');
        document.body.appendChild(bar);
        render(
            <div data-testid="header">
                <ReviewActions host={bar}>
                    <button>Save</button>
                </ReviewActions>
            </div>,
        );
        expect(bar).toContainElement(screen.getByRole('button', { name: 'Save' }));
        expect(screen.getByTestId('header')).toBeEmptyDOMElement();
        bar.remove();
    });

    it('renders nothing until the docked bar exists', () => {
        render(
            <ReviewActions host={null}>
                <button>Save</button>
            </ReviewActions>,
        );
        expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    });
});

describe('InspectorPlacement', () => {
    it('is a column of its own in the wide layout', () => {
        render(
            <div data-testid="split">
                <InspectorPlacement inline={false} slot={null}>
                    <p>inspector</p>
                </InspectorPlacement>
            </div>,
        );
        expect(screen.getByTestId('split')).toContainElement(screen.getByText('inspector'));
        expect(screen.queryByTestId('review-inline-inspector')).not.toBeInTheDocument();
    });

    it('moves into the slot under the selected title in the phone layout', () => {
        const slot = document.createElement('div');
        document.body.appendChild(slot);
        render(
            <div data-testid="split">
                <InspectorPlacement inline slot={slot}>
                    <p>inspector</p>
                </InspectorPlacement>
            </div>,
        );
        expect(slot).toContainElement(screen.getByText('inspector'));
        expect(screen.getByTestId('split')).toBeEmptyDOMElement();
        slot.remove();
    });
});
