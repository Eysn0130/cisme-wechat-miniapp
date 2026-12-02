import { commerceContextRevision } from "./commerce-command-store";

type SessionRejection = { token: string; environment: string; revision: number; mayRedirect: boolean };
let rejected: SessionRejection | null = null;
const observers = new Map<object, (rejection: SessionRejection) => void>();

export function requestEnvironment(): string {
  const data = getApp<IAppOption>().globalData;
  return JSON.stringify([data.apiBaseUrl, data.cloudFunction?.env ?? null, data.cloudFunction?.name ?? null]);
}

export function clearSessionRejection(): void {
  rejected = null;
}

export function rejectedSessionFor(token: string): SessionRejection | null {
  if (rejected?.token !== token || getApp<IAppOption>().globalData.sessionToken) return null;
  return rejected.environment === requestEnvironment() ? rejected : null;
}

export function recordSessionRejection(rejection: SessionRejection): void {
  rejected = rejection;
  // Dispatch after the native response callback returns.
  void Promise.resolve().then(() => {
    if (rejectedSessionFor(rejection.token) !== rejection) return;
    for (const notify of observers.values()) notify(rejection);
  });
}

export function watchSessionRejection(page: object, onReject: (token: string) => void): void {
  stopWatchingSessionRejection(page);
  const { sessionToken: token } = getApp<IAppOption>().globalData;
  if (!token) return;
  const environment = requestEnvironment(), revision = commerceContextRevision();
  observers.set(page, rejection => {
    if (rejection.token !== token || rejection.revision !== revision || rejection.environment !== environment) return;
    stopWatchingSessionRejection(page);
    onReject(token);
  });
}

export function stopWatchingSessionRejection(page: object): void {
  observers.delete(page);
}
