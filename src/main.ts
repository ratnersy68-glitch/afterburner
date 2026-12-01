import './style.css';
import { Game } from './game';
import { initMenu } from './ui/menu';

const canvas = document.getElementById('view') as HTMLCanvasElement;

try {
  const game = new Game(canvas);
  game.start();
  if (import.meta.env.DEV) Object.assign(window, { game });
  initMenu(game).catch((err) => fail(err));
} catch (err) {
  fail(err);
}

function fail(err: unknown): void {
  console.error(err);
  // the loading screen is still up if start-up failed
  const status = document.getElementById('loading-text')!;
  status.textContent = `Afterburner could not start: ${(err as Error).message}. A browser with WebGL 2 is required.`;
}
