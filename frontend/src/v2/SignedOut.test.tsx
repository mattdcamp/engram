import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SignedOut } from './SignedOut';

describe('the signed-out page', () => {
    it('says signed out and offers to sign in again, back to the start', () => {
        render(<SignedOut search="" />);
        expect(screen.getByRole('heading', { name: 'Signed out' })).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/api/auth/login?next=%2F');
    });

    it.each([
        ['denied', 'Not allowed', /isn’t in a group/],
        ['failed', 'Sign-in failed', /didn’t finish/],
        ['expired', 'Sign-in failed', /another browser/],
    ])('explains a refused sign-in (%s)', (reason, heading, line) => {
        render(<SignedOut search={`?reason=${reason}`} />);
        expect(screen.getByRole('heading', { name: heading })).toBeInTheDocument();
        expect(screen.getByText(line)).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Sign in' })).toBeInTheDocument();
    });

    it('ignores a reason it does not know', () => {
        render(<SignedOut search="?reason=<script>" />);
        expect(screen.getByRole('heading', { name: 'Signed out' })).toBeInTheDocument();
    });
});
