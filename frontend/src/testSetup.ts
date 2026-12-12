import { configure } from '@testing-library/react';

// A page's first render in a test file also pays for loading the app. On a busy
// machine that passes Testing Library's default 1 s wait, and the first test of
// a file fails for no fault of its own. Vitest's own 5 s per-test limit stays.
configure({ asyncUtilTimeout: 3000 });
