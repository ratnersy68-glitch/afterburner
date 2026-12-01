// Talks to the match server's account endpoints. The login session is a random
// token kept in this browser; it is sent in request bodies, never in URLs.
import type { ProfileData } from '../../shared/profileData';
import { serverUrl } from './connection';

const SESSION_KEY = 'afterburner.session';

export interface Account {
  id: string;
  username: string;
  profile: ProfileData;
}

/** A failure worth showing to the player as it is. */
export class AccountProblem extends Error {
  constructor(message: string, readonly status = 0) {
    super(message);
  }
}

function stored(): string | null {
  try {
    return localStorage.getItem(SESSION_KEY);
  } catch {
    return null;
  }
}

export class AccountClient {
  token: string | null = stored();

  private remember(token: string | null): void {
    this.token = token;
    try {
      if (token) localStorage.setItem(SESSION_KEY, token);
      else localStorage.removeItem(SESSION_KEY);
    } catch {
      /* this visit only */
    }
  }

  /** A free host may need up to a minute to wake the server, hence the long wait. */
  private async call<T>(path: string, body: object, timeout = 70_000, keepalive = false): Promise<T> {
    const base = serverUrl().replace(/^ws/, 'http');
    if (!base) throw new AccountProblem('Online accounts are not set up on this build.');
    let r: Response;
    try {
      r = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
        keepalive,
      });
    } catch (err) {
      throw new AccountProblem(
        (err as Error).name === 'TimeoutError'
          ? 'The server did not answer in time. It may still be waking up: try again.'
          : 'Cannot reach the server. Check the connection; a sleeping server takes up to a minute to wake.',
      );
    }
    const data = (await r.json().catch(() => ({}))) as T & { error?: string };
    if (!r.ok) throw new AccountProblem(data.error ?? `The server answered ${r.status}.`, r.status);
    return data;
  }

  async register(username: string, password: string, carry: ProfileData | null) {
    const r = await this.call<{ token: string; account: Account; recoveryCode: string }>('/api/auth/register', { username, password, profile: carry });
    this.remember(r.token);
    return r;
  }

  async login(username: string, password: string) {
    const r = await this.call<{ token: string; account: Account }>('/api/auth/login', { username, password });
    this.remember(r.token);
    return r;
  }

  async recover(username: string, recoveryCode: string, password: string) {
    const r = await this.call<{ token: string; account: Account; recoveryCode: string }>('/api/auth/recover', { username, recoveryCode, password });
    this.remember(r.token);
    return r;
  }

  /** The account for the saved session, or null if there is none or it expired. */
  async current(): Promise<Account | null> {
    if (!this.token) return null;
    try {
      return (await this.call<{ account: Account }>('/api/account', { token: this.token })).account;
    } catch (err) {
      if ((err as AccountProblem).status === 401) {
        this.remember(null);
        return null;
      }
      throw err;
    }
  }

  async save(profile: ProfileData, urgent: boolean): Promise<void> {
    if (!this.token) return;
    // keepalive lets a save finish while the page is closing
    await this.call('/api/account/save', { token: this.token, profile }, 20_000, urgent);
  }

  async logout(): Promise<void> {
    const token = this.token;
    this.remember(null);
    if (token) await this.call('/api/auth/logout', { token }, 10_000).catch(() => {});
  }

  async remove(password: string): Promise<void> {
    await this.call('/api/account/delete', { token: this.token, password });
    this.remember(null);
  }
}
