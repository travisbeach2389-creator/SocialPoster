import { ServiceError } from './errors.js';

export const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Sends a request and returns the JSON answer. Never puts the address in an error, because it can hold a token. */
export async function requestJson(service, url, options = {}) {
  let response, body;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(60_000), ...options });
    body = await response.json();
  } catch {
    throw new ServiceError(`Lost contact with ${service}. Check your account there before posting again.`);
  }
  return { ok: response.ok, status: response.status, body };
}
