import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DockOnPhone, InspectorPlacement } from './phoneLayout';

describe('DockOnPhone', () => {
    it('renders in place in the wide layout', () => {
        render(
            <div data-testid="header">
                <DockOnPhone host={undefined}>
                    <button>Save</button>
                </DockOnPhone>
            </div>,
        );
        expect(screen.getByTestId('header')).toContainElement(screen.getByRole('button', { name: 'Save' }));
    });

    it('renders into the docked bar in the phone layout', () => {
        const bar = document.createElement('div');
        document.body.appendChild(bar);
        render(
            <div data-testid="header">
                <DockOnPhone host={bar}>
                    <button>Save</button>
                </DockOnPhone>
            </div>,
        );
        expect(bar).toContainElement(screen.getByRole('button', { name: 'Save' }));
        expect(screen.getByTestId('header')).toBeEmptyDOMElement();
        bar.remove();
    });

    it('renders nothing until the docked bar exists', () => {
        render(
            <DockOnPhone host={null}>
                <button>Save</button>
            </DockOnPhone>,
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
