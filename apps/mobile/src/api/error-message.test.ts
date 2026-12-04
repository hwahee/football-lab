import { describe, expect, test } from 'bun:test';

import { ApiError, NetworkError } from './client';
import { errorMessageKey } from './error-message';

describe('errorMessageKey', () => {
  test('transport failures read as a network error', () => {
    expect(errorMessageKey(new NetworkError(new TypeError('offline')))).toBe('error.network');
  });

  test('API errors are explained by code, not by message', () => {
    const cases = [
      ['VALIDATION_ERROR', 'error.validation'],
      ['NOT_FOUND', 'error.notFound'],
      ['UNAUTHORIZED', 'error.unauthorized'],
      ['FORBIDDEN', 'error.forbidden'],
      ['UPGRADE_REQUIRED', 'error.upgradeRequired'],
      ['INTERNAL_ERROR', 'error.internal'],
    ] as const;
    for (const [code, key] of cases) {
      expect(errorMessageKey(new ApiError(400, code, 'server text'))).toBe(key);
    }
  });

  test('anything else is an unexpected error', () => {
    expect(errorMessageKey(new Error('boom'))).toBe('error.internal');
    expect(errorMessageKey(undefined)).toBe('error.internal');
  });
});
