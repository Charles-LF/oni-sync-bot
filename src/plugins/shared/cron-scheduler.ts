import type { Context } from "koishi";
import { getErrorMessage, logger } from "../../utils/tools";
import { nextCronTime, parseCron, type CronSchedule } from "../../utils/cron";

/** 定时任务回调：抛错只记日志，不影响后续调度 */
export type CronTask = () => unknown | Promise<unknown>;

export interface CronJobInfo {
  id: string;
  name: string;
  expression: string;
  next?: Date;
}

export interface CronScheduler {
  (expression: string, task: CronTask, name?: string): string;
  cancel(id: string): void;
  list(): CronJobInfo[];
}

declare module "koishi" {
  interface Context {
    /** 插件内置 cron 调度器（不依赖 koishi-plugin-cron） */
    oniCron: CronScheduler;
  }
}

const MAX_DELAY = 2 ** 31 - 1;

interface JobState {
  info: CronJobInfo;
  schedule: CronSchedule;
  task: CronTask;
  timer?: () => void;
  running: boolean;
  cancelled: boolean;
}

/**
 * 用 `ctx.setTimeout` 排期的极简 cron。
 * 同一任务串行执行（上次未结束则本次跳过），异常只记日志。
 */
export function createCronScheduler(ctx: Context): CronScheduler {
  const jobs = new Map<string, JobState>();
  let seq = 0;

  const scheduleNext = (id: string): void => {
    const job = jobs.get(id);
    if (!job || job.cancelled) return;

    const next = nextCronTime(job.schedule, new Date());
    if (!next) {
      logger.warn(
        `定时任务「${job.info.name}」的表达式 ${job.info.expression} 未来 4 年内不会触发，已停用`,
      );
      return;
    }
    job.info.next = next;

    const delay = Math.max(0, next.getTime() - Date.now());
    try {
      job.timer = ctx.setTimeout(
        () => {
          if (delay > MAX_DELAY) {
            scheduleNext(id);
            return;
          }
          void fire(id);
        },
        Math.min(delay, MAX_DELAY),
      );
    } catch (error) {
      // 上下文已失活（HMR / 插件卸载）
      job.cancelled = true;
      job.timer = undefined;
      logger.debug(
        `定时任务「${job.info.name}」停止排期：${getErrorMessage(error)}`,
      );
    }
  };

  const fire = async (id: string): Promise<void> => {
    const job = jobs.get(id);
    if (!job || job.cancelled) return;

    job.timer = undefined;
    if (job.running) {
      logger.warn(`定时任务「${job.info.name}」上一次还没跑完，本次跳过`);
    } else {
      job.running = true;
      try {
        await job.task();
      } catch (error) {
        logger.error(
          `定时任务「${job.info.name}」执行失败：${getErrorMessage(error)}`,
        );
      } finally {
        job.running = false;
      }
    }
    scheduleNext(id);
  };

  const register = ((
    expression: string,
    task: CronTask,
    name?: string,
  ): string => {
    let schedule: CronSchedule;
    try {
      schedule = parseCron(expression);
    } catch (error) {
      logger.error(
        `定时任务表达式无效「${expression}」：${getErrorMessage(error)}，已跳过`,
      );
      return "";
    }

    const id = `oni-cron-${++seq}`;
    jobs.set(id, {
      info: { id, name: name ?? expression, expression: schedule.expression },
      schedule,
      task,
      running: false,
      cancelled: false,
    });
    logger.debug(`已注册定时任务「${name ?? expression}」（${expression}）`);
    scheduleNext(id);
    return id;
  }) as CronScheduler;

  register.cancel = (id: string) => {
    const job = jobs.get(id);
    if (!job) return;
    job.cancelled = true;
    job.timer?.();
    jobs.delete(id);
  };

  register.list = () => [...jobs.values()].map((job) => ({ ...job.info }));

  return register;
}
