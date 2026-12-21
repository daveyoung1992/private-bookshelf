const statusCodes: Readonly<Record<number, string>> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  405: 'method_not_allowed',
  409: 'conflict',
  412: 'precondition_failed',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  416: 'invalid_range',
  422: 'unprocessable_entity',
  429: 'too_many_requests',
  500: 'internal_error',
  502: 'bad_gateway',
  503: 'service_unavailable',
  504: 'gateway_timeout',
};

// Some routes historically returned a machine code in error alone. Preserve
// that code for clients that now prefer code, without slugifying prose.
export function responseBody(status: number, value: unknown): unknown {
  if (status < 400 || !value || typeof value !== 'object' || !('error' in value)
    || typeof value.error !== 'string') return value;
  if ('code' in value && typeof value.code === 'string' && value.code) return value;
  const code = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(value.error)
    ? value.error : statusCodes[status] ?? 'http_error';
  return { ...value, code };
}
