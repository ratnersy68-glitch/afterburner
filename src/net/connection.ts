// Connection to the match server: joining, lobby messages, latency, reconnection.
import { Client, type Room } from '@colyseus/sdk';
import {
  PROTOCOL, ROOM_PRIVATE, ROOM_QUICK, type InputMessage, type Loadout, type RoomInfo, type Rules, type Snapshot,
} from '../../shared/protocol';

const TOKEN_KEY = 'afterburner.reconnect';

/**
 * Where the match server lives: VITE_SERVER_URL for deployed builds, this
 * machine's port 2567 in development. Empty means online play is not set up.
 */
export function serverUrl(): string {
  const configured = import.meta.env.VITE_SERVER_URL as string | undefined;
  if (configured) return configured.replace(/\/$/, '');
  if (!import.meta.env.DEV) return '';
  const override = new URLSearchParams(location.search).get('server');
  return override ?? `ws://${location.hostname}:2567`;
}

export type ServerState = 'up' | 'down' | 'refused' | 'outdated' | 'none';

/** A free host that put the server to sleep needs a while to wake it. */
export async function serverStatus(timeout = 10000): Promise<ServerState> {
  const url = serverUrl();
  if (!url) return 'none';
  try {
    const r = await fetch(`${url.replace(/^ws/, 'http')}/api/status`, { signal: AbortSignal.timeout(timeout) });
    if (!r.ok) return 'down';
    const s = (await r.json()) as { protocol?: number; allowed?: boolean };
    if (s.allowed === false) return 'refused';
    if (s.protocol !== PROTOCOL) return 'outdated';
    return 'up';
  } catch {
    return 'down';
  }
}

export async function serverReachable(timeout?: number): Promise<boolean> {
  return (await serverStatus(timeout)) === 'up';
}

export interface ConnectionHandlers {
  room(info: RoomInfo): void;
  snapshot(s: Snapshot): void;
  /** The link dropped and is being retried. */
  dropped(): void;
  restored(): void;
  /** The room is gone for good. */
  closed(reason: string): void;
}

export class Connection {
  latency = 0;
  private timer = 0;
  private leaving = false;

  private constructor(private room: Room, handlers: ConnectionHandlers) {
    room.onMessage('room', (info: RoomInfo) => {
      if (info.protocol !== PROTOCOL) {
        this.leave();
        handlers.closed('This game is out of date. Reload the page.');
        return;
      }
      handlers.room(info);
    });
    room.onMessage('snap', (s: Snapshot) => handlers.snapshot(s));
    room.onMessage('pong', (m: { t: number }) => {
      const rtt = performance.now() - m.t;
      this.latency = this.latency ? this.latency * 0.7 + rtt * 0.3 : rtt;
    });
    room.reconnection.minUptime = 0;
    room.onDrop(() => handlers.dropped());
    room.onReconnect(() => {
      this.saveToken();
      handlers.restored();
      room.send('hello');
    });
    room.onLeave((code) => {
      clearInterval(this.timer);
      if (this.leaving) return;
      this.forget();
      handlers.closed(`Disconnected from the match (code ${code}).`);
    });
    this.timer = window.setInterval(() => room.send('ping', { t: performance.now(), rtt: this.latency }), 1000);
    this.saveToken();
    room.send('hello');
    room.send('ping', { t: performance.now(), rtt: 0 });
  }

  private static client(): Client {
    const url = serverUrl();
    if (!url) throw new Error('Online play is not configured for this build.');
    return new Client(url);
  }

  static async quickMatch(loadout: Loadout, h: ConnectionHandlers): Promise<Connection> {
    return new Connection(await Connection.client().joinOrCreate(ROOM_QUICK, loadout), h);
  }

  static async createPrivate(loadout: Loadout, rules: Rules, h: ConnectionHandlers): Promise<Connection> {
    return new Connection(await Connection.client().create(ROOM_PRIVATE, { ...loadout, rules }), h);
  }

  static async joinCode(code: string, loadout: Loadout, spectate: boolean, h: ConnectionHandlers): Promise<Connection> {
    return new Connection(await Connection.client().joinById(code, { ...loadout, spectate }), h);
  }

  /** After a page reload, return to a match that is still holding our seat. */
  static async resume(h: ConnectionHandlers): Promise<Connection | null> {
    let token: string | null = null;
    try {
      token = sessionStorage.getItem(TOKEN_KEY);
    } catch {
      /* storage blocked */
    }
    if (!token) return null;
    try {
      return new Connection(await Connection.client().reconnect(token), h);
    } catch {
      try {
        sessionStorage.removeItem(TOKEN_KEY);
      } catch {
        /* ignore */
      }
      return null;
    }
  }

  private saveToken(): void {
    try {
      sessionStorage.setItem(TOKEN_KEY, this.room.reconnectionToken);
    } catch {
      /* reconnecting after a reload will not be possible */
    }
  }

  private forget(): void {
    try {
      sessionStorage.removeItem(TOKEN_KEY);
    } catch {
      /* ignore */
    }
  }

  input(i: InputMessage): void {
    // stale inputs are worthless: never queue them while disconnected
    if (!this.room.reconnection.isReconnecting) this.room.send('input', i);
  }

  loadout(l: Loadout): void {
    this.room.send('loadout', l);
  }

  ready(on: boolean): void {
    this.room.send('ready', on);
  }

  rematch(): void {
    this.room.send('rematch');
  }

  leave(): void {
    this.leaving = true;
    clearInterval(this.timer);
    this.forget();
    void this.room.leave();
  }
}
