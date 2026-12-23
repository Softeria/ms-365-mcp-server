import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContext {
  accessToken: string;
  graphAccepted?: boolean;
  tokenRejected?: boolean;
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

export function getRequestTokens(): RequestContext | undefined {
  return requestContext.getStore();
}
