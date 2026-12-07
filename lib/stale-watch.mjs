/**
 * The periodic health watcher: the only timer the plugin owns.
 *
 * ## Why a re-armed `setTimeout` instead of `setInterval`
 *
 * The interval is a volatile setting (`staleCheckHours`). A `setInterval` captures
 * its delay when it is armed, so changing the setting in the settings page would
 * not apply until a restart. Re-arming after every round re-reads the live value,
 * and it also makes "one round at a time" trivial: a round that takes longer than
 * the interval does not stack up behind itself.
 *
 * ## Why probing is off the critical path
 *
 * The first round is delayed (`startupDelayMs`, one minute by default) so a dsh
 * start never pays for a batch of TCP handshakes before the UI is usable. Every
 * round is also wrapped: a probe failure is data (it is what the round records), and
 * any unexpected error is logged and swallowed — a background timer must never
 * become an unhandled rejection that takes the host down.
 *
 * ## Disposal
 *
 * The timer is `unref()`ed so it never holds the process open, and `dispose()`
 * clears it so a plugin disable/enable cycle leaves nothing behind.
 *
 * @module dsh-ssh/lib/stale-watch
 */

import { nextRoundDelayMs } from './stale.mjs';

/**
 * Start the watcher.
 *
 * @param {{
 *   service: { staleRound: (options?: { reason?: string }) => Promise<any> },
 *   options: () => { staleCheckHours: number },
 *   logger?: { warn?: (message: string) => void, info?: (message: string) => void },
 *   startupDelayMs?: number,
 *   now?: () => number,
 * }} spec - the environment.
 * @returns {() => void} dispose function.
 */
export function startStaleWatcher(spec) {
  const { service, options, logger } = spec;
  const startupDelayMs = Number.isFinite(spec.startupDelayMs) ? Math.max(0, spec.startupDelayMs) : 60_000;
  const now = typeof spec.now === 'function' ? spec.now : Date.now;
  let timer;
  let disposed = false;
  let running = false;
  let rounds = 0;

  /** @param {number} delayMs - when to wake up next. */
  function arm(delayMs) {
    if (disposed) return;
    // No artificial floor: the startup delay is explicit, and a round delay always
    // comes from nextRoundDelayMs (>= 10 minutes).
    timer = setTimeout(tick, Math.max(1, delayMs));
    timer.unref?.();
  }

  async function tick() {
    timer = undefined;
    if (disposed) return;
    if (running) {
      // A round outlived its interval (many servers, slow links): do not stack.
      arm(nextRoundDelayMs(options().staleCheckHours));
      return;
    }
    running = true;
    try {
      const summary = await service.staleRound();
      rounds += 1;
      if (summary.healthError !== '') {
        // A corrupt health book means "no checks recorded", and no deletion either
        // (the round refuses to write it). Say so once per round instead of failing
        // silently.
        logger?.warn?.(`dsh-ssh: 健康记录不可用，本轮不删除任何服务器：${summary.healthError}`);
      }
      if (summary.checked > 0 || summary.removed.length > 0) {
        logger?.info?.(
          `dsh-ssh: 健康检查第 ${rounds} 轮：探测 ${summary.checked} 台，正常 ${summary.ok}，失败 ${summary.failed}`
            + `${summary.notCounted > 0 ? `（另有 ${summary.notCounted} 台本地配置/凭据问题，不计入失效计时）` : ''}，`
            + `跳过（标星）${summary.skipped}${summary.removed.length > 0 ? `，自动删除 ${summary.removed.join('、')}` : ''}。`,
        );
      }
    } catch (error) {
      logger?.warn?.(`dsh-ssh: 健康检查失败（下一轮继续）：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      running = false;
      if (!disposed) arm(nextRoundDelayMs(options().staleCheckHours));
    }
  }

  arm(startupDelayMs);
  return () => {
    disposed = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
}
