/**
 * Why a request failed, in the user's words — a key of the app's message
 * catalog chosen by the error's `code`, never by its `message` (see
 * @shared/api/errors). Screens show it when a write fails, so a failure is
 * never silent.
 */
import type { MessageKey } from '../i18n/translate';
import { ApiError, NetworkError } from './client';

export function errorMessageKey(error: unknown): MessageKey {
  if (error instanceof NetworkError) return 'error.network';
  if (!(error instanceof ApiError)) return 'error.internal';
  switch (error.code) {
    case 'VALIDATION_ERROR':
      return 'error.validation';
    case 'NOT_FOUND':
      return 'error.notFound';
    case 'UNAUTHORIZED':
      return 'error.unauthorized';
    case 'FORBIDDEN':
      return 'error.forbidden';
    case 'UPGRADE_REQUIRED':
      return 'error.upgradeRequired';
    default:
      return 'error.internal';
  }
}
