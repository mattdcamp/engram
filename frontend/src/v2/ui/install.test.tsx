import '@testing-library/jest-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { InstallApp } from '../settings/InstallApp';
import { installCommand, installOffer, listenForInstall, resetInstallForTests } from './install';
import { applyBarColour } from './theme';
import manifestText from '../../../public/manifest.webmanifest?raw';
import page from '../../../index.html?raw';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const IPAD = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

function device({ ua = CHROME, touch = 0, standalone = false } = {}) {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua);
    Object.defineProperty(navigator, 'maxTouchPoints', { value: touch, configurable: true });
    vi.stubGlobal(
        'matchMedia',
        (query: string) =>
            ({
                matches: standalone && query === '(display-mode: standalone)',
                media: query,
                addEventListener: () => {},
                removeEventListener: () => {},
            }) as unknown as MediaQueryList,
    );
}

/** What Chrome fires when the page can be installed. */
function firePrompt(outcome: 'accepted' | 'dismissed' = 'accepted') {
    const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
        prompt: vi.fn(async () => {}),
        userChoice: Promise.resolve({ outcome }),
    });
    act(() => void window.dispatchEvent(event));
    return event;
}

beforeAll(() => listenForInstall(window));

afterEach(() => {
    act(() => resetInstallForTests());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete (navigator as { maxTouchPoints?: number }).maxTouchPoints;
});

describe('install as an app', () => {
    it('is offered once the browser fires its install prompt, and opens it', async () => {
        device();
        render(<InstallApp />);
        expect(screen.queryByRole('region', { name: 'Install as an app' })).not.toBeInTheDocument();

        const event = firePrompt();
        expect(event.defaultPrevented).toBe(true);
        expect(installOffer()).toBe('prompt');
        await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Install' })));
        expect(event.prompt).toHaveBeenCalledOnce();
        // The prompt can be used once: the offer goes until the browser gives a new one.
        expect(screen.queryByRole('region', { name: 'Install as an app' })).not.toBeInTheDocument();
    });

    it('says nothing when already running as the installed app', () => {
        device({ standalone: true });
        firePrompt();
        render(<InstallApp />);
        expect(installOffer()).toBe('installed');
        expect(screen.queryByRole('region', { name: 'Install as an app' })).not.toBeInTheDocument();
        expect(installCommand('installed', vi.fn()).enabled).toBe(false);
    });

    it('says nothing once the app has been installed from this page', () => {
        device();
        firePrompt();
        act(() => void window.dispatchEvent(new Event('appinstalled')));
        expect(installOffer()).toBe('installed');
    });

    it('treats an iOS home-screen app as installed', () => {
        device({ ua: IPHONE, touch: 5 });
        Object.defineProperty(navigator, 'standalone', { value: true, configurable: true });
        try {
            expect(installOffer()).toBe('installed');
        } finally {
            delete (navigator as Navigator & { standalone?: boolean }).standalone;
        }
    });

    it('gives the Share steps on an iPhone, which has no install prompt', () => {
        device({ ua: IPHONE, touch: 5 });
        render(<InstallApp />);
        const section = screen.getByRole('region', { name: 'Install as an app' });
        expect(section).toHaveTextContent('Tap Share, then Add to Home Screen.');
        expect(screen.queryByRole('button', { name: 'Install' })).not.toBeInTheDocument();
    });

    it('knows an iPad by its touch screen, though it says it is a Mac', () => {
        device({ ua: IPAD, touch: 5 });
        expect(installOffer()).toBe('ios');
        device({ ua: IPAD, touch: 0 });
        expect(installOffer()).toBe('none');
    });

    it('offers nothing where the browser cannot install', () => {
        device();
        render(<InstallApp />);
        expect(installOffer()).toBe('none');
        expect(screen.queryByRole('region', { name: 'Install as an app' })).not.toBeInTheDocument();
        expect(installCommand('none', vi.fn()).enabled).toBe(false);
    });

    it('the palette command opens the prompt, or the iOS steps', () => {
        device();
        const event = firePrompt();
        const showSteps = vi.fn();
        installCommand('prompt', showSteps).perform();
        expect(event.prompt).toHaveBeenCalledOnce();
        expect(showSteps).not.toHaveBeenCalled();

        const ios = installCommand('ios', showSteps);
        expect(ios.enabled).toBe(true);
        ios.perform();
        expect(showSteps).toHaveBeenCalledOnce();
    });
});

describe('bar colour', () => {
    function metas() {
        document.head.innerHTML = `
            <meta name="theme-color" content="#16181d" media="(prefers-color-scheme: dark)">
            <meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">`;
    }
    const contents = () => [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')].map((m) => m.content);

    it('follows the theme setting, and each scheme while it matches the device', () => {
        metas();
        applyBarColour('light');
        expect(contents()).toEqual(['#ffffff', '#ffffff']);
        applyBarColour('dark');
        expect(contents()).toEqual(['#16181d', '#16181d']);
        applyBarColour('system');
        expect(contents()).toEqual(['#16181d', '#ffffff']);
    });
});

describe('manifest', () => {
    // Valid JSON, or this throws and every test below fails.
    const manifest = JSON.parse(manifestText);
    const publicFiles = Object.keys(import.meta.glob('../../../public/brand/web/*')).map((path) =>
        path.replace('../../../public', ''),
    );

    it('has what an install needs', () => {
        expect(manifest).toMatchObject({ name: 'Engram', start_url: '/', scope: '/', display: 'standalone' });
        expect(manifest.short_name).toBeTruthy();
        expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/i);
        expect(manifest.background_color).toMatch(/^#[0-9a-f]{6}$/i);
        const sizes = (purpose: string) =>
            manifest.icons
                .filter((i: { purpose?: string }) => (i.purpose ?? 'any').split(' ').includes(purpose))
                .map((i: { sizes: string }) => i.sizes);
        expect(sizes('any')).toEqual(expect.arrayContaining(['192x192', '512x512']));
        expect(sizes('maskable')).toContain('512x512');
    });

    it('points only at icons that exist, and shortcuts at real screens', () => {
        const srcs: string[] = [
            ...manifest.icons.map((i: { src: string }) => i.src),
            ...manifest.shortcuts.flatMap((s: { icons?: { src: string }[] }) => (s.icons ?? []).map((i) => i.src)),
        ];
        for (const src of srcs) expect(publicFiles).toContain(src);
        expect(publicFiles).toContain('/brand/web/apple-touch-icon.png');
        expect(manifest.shortcuts.map((s: { url: string }) => s.url)).toEqual(['/review', '/history']);
    });

    it('is linked from the page with credentials, so it gets through the gateway sign-in', () => {
        expect(page).toMatch(/<link rel="manifest" href="\/manifest\.webmanifest" crossorigin="use-credentials" \/>/);
        expect(page).toMatch(/<link rel="apple-touch-icon" href="\/brand\/web\/apple-touch-icon\.png" \/>/);
        expect(page).toContain('viewport-fit=cover');
    });
});
