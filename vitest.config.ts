import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'json-summary', 'lcov'],
      // The security core, not the whole tree. Covering `src/**` would average
      // the signer boundary together with ABI constants and chain metadata,
      // where a high number means nothing. These four files are where a missed
      // branch is a missed attack.
      include: [
        'src/wallet/agent-wallet.ts',
        'src/policy/**',
        'src/core/url-policy.ts',
        'src/core/redact.ts',
      ],
      // Set just under the measured figures so the gate catches a regression
      // without failing on an unrelated one-line change. Raise these when the
      // measured numbers rise; never lower them to make a build pass.
      thresholds: { lines: 85, functions: 86, branches: 77, statements: 83 },
    },
    projects: [
      {
        test: {
          name: 'unit',
          include: ['tests/**/*.test.ts'],
          exclude: ['tests/live/**'],
          environment: 'node',
          testTimeout: 20_000,
        },
      },
      {
        test: {
          name: 'live',
          include: ['tests/live/**/*.test.ts'],
          environment: 'node',
          testTimeout: 180_000,
        },
      },
    ],
  },
});
