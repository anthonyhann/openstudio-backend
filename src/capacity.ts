import type { Shot } from './contract.js';

export type CapacityProfile = {
  source: 'declared' | 'derived' | 'unknown';
  minShotSeconds: number;
  maxShotSeconds: number;
  maxTitleChars: number;
  maxBodyChars: number;
  maxCaptionChars: number;
  maxOnScreenChars: number;
  maxListItems: number;
  maxListItemChars: number;
};

export type CapacityIssue = {
  code: string;
  severity: 'warning' | 'error';
  shotId?: string;
  message: string;
};

export type CapacityUsage = {
  title: number;
  body: number;
  caption: number;
  onScreen: number;
  duration: number;
};

export type ShotCapacityResult = {
  status: 'fit' | 'tight' | 'overflow';
  score: number;
  usage: CapacityUsage;
  chars: {
    title: number;
    body: number;
    caption: number;
    onScreen: number;
  };
  issues: CapacityIssue[];
};

const DECLARED: Record<Shot['look'], CapacityProfile> = {
  signal: {
    source: 'declared',
    minShotSeconds: 1.2,
    maxShotSeconds: 8,
    maxTitleChars: 36,
    maxBodyChars: 110,
    maxCaptionChars: 130,
    maxOnScreenChars: 140,
    maxListItems: 4,
    maxListItemChars: 28,
  },
  editorial: {
    source: 'declared',
    minShotSeconds: 1.2,
    maxShotSeconds: 8,
    maxTitleChars: 34,
    maxBodyChars: 100,
    maxCaptionChars: 130,
    maxOnScreenChars: 130,
    maxListItems: 4,
    maxListItemChars: 26,
  },
  paper: {
    source: 'declared',
    minShotSeconds: 1.2,
    maxShotSeconds: 8,
    maxTitleChars: 38,
    maxBodyChars: 120,
    maxCaptionChars: 140,
    maxOnScreenChars: 150,
    maxListItems: 4,
    maxListItemChars: 30,
  },
  terminal: {
    source: 'declared',
    minShotSeconds: 1.2,
    maxShotSeconds: 8,
    maxTitleChars: 38,
    maxBodyChars: 100,
    maxCaptionChars: 130,
    maxOnScreenChars: 130,
    maxListItems: 4,
    maxListItemChars: 26,
  },
};

export function capacityForLook(
  look: Shot['look'],
  source: CapacityProfile['source'] = 'declared',
): CapacityProfile {
  return { ...DECLARED[look], source };
}

export function capacityForLookName(
  look: string,
  source: CapacityProfile['source'] = 'declared',
): CapacityProfile | null {
  if (!(look in DECLARED)) return null;
  return capacityForLook(look as Shot['look'], source);
}

export function visibleChars(value: string) {
  return Array.from(value.replace(/\s+/gu, '')).length;
}

function ratio(value: number, limit: number) {
  if (limit <= 0) return 0;
  return value / limit;
}

export function evaluateShotCapacity(
  shot: Pick<Shot, 'id' | 'title' | 'body' | 'caption' | 'layout' | 't0' | 't1'>,
  profile: CapacityProfile,
): ShotCapacityResult {
  const title = visibleChars(shot.title);
  const body = visibleChars(shot.body);
  const caption = visibleChars(shot.caption);
  const onScreen = title + body;
  const duration = Math.max(0, shot.t1 - shot.t0);
  const issues: CapacityIssue[] = [];

  if (duration < profile.minShotSeconds) {
    issues.push({
      code: 'shot-too-short',
      severity: 'error',
      shotId: shot.id,
      message: `${shot.id} 只有 ${duration.toFixed(2)}s，低于该模板最短 ${profile.minShotSeconds.toFixed(2)}s`,
    });
  }
  if (duration > profile.maxShotSeconds) {
    issues.push({
      code: 'shot-too-long',
      severity: 'error',
      shotId: shot.id,
      message: `${shot.id} 达到 ${duration.toFixed(2)}s，超过该模板最长 ${profile.maxShotSeconds.toFixed(2)}s`,
    });
  }
  if (title > profile.maxTitleChars) {
    issues.push({
      code: 'title-overflow',
      severity: 'error',
      shotId: shot.id,
      message: `标题 ${title} 字，超过 ${profile.maxTitleChars} 字容量`,
    });
  }
  if (body > profile.maxBodyChars) {
    issues.push({
      code: 'body-overflow',
      severity: 'error',
      shotId: shot.id,
      message: `正文 ${body} 字，超过 ${profile.maxBodyChars} 字容量`,
    });
  }
  if (caption > profile.maxCaptionChars) {
    issues.push({
      code: 'caption-overflow',
      severity: 'error',
      shotId: shot.id,
      message: `字幕 ${caption} 字，超过 ${profile.maxCaptionChars} 字容量`,
    });
  }
  if (onScreen > profile.maxOnScreenChars) {
    issues.push({
      code: 'on-screen-overflow',
      severity: 'error',
      shotId: shot.id,
      message: `屏幕文字共 ${onScreen} 字，超过 ${profile.maxOnScreenChars} 字上限`,
    });
  }

  if (shot.layout === 'list') {
    const items = shot.body
      .split(/[；;\n]+/u)
      .map((item) => item.trim())
      .filter(Boolean);
    if (items.length > profile.maxListItems) {
      issues.push({
        code: 'list-too-many-items',
        severity: 'error',
        shotId: shot.id,
        message: `清单 ${items.length} 项，超过 ${profile.maxListItems} 项`,
      });
    }
    for (const item of items) {
      const length = visibleChars(item);
      if (length > profile.maxListItemChars) {
        issues.push({
          code: 'list-item-too-long',
          severity: 'error',
          shotId: shot.id,
          message: `清单项「${item.slice(0, 18)}」${length} 字，超过 ${profile.maxListItemChars} 字`,
        });
      }
    }
  }

  const usage: CapacityUsage = {
    title: ratio(title, profile.maxTitleChars),
    body: ratio(body, profile.maxBodyChars),
    caption: ratio(caption, profile.maxCaptionChars),
    onScreen: ratio(onScreen, profile.maxOnScreenChars),
    duration: duration > profile.maxShotSeconds
      ? 1
      : duration < profile.minShotSeconds
        ? 1
        : Math.max(0.05, Math.min(1, duration / profile.maxShotSeconds)),
  };
  const longestUsage = Math.max(usage.title, usage.body, usage.caption, usage.onScreen);
  if (longestUsage >= 0.84 && !issues.some((issue) => issue.severity === 'error')) {
    issues.push({
      code: 'capacity-tight',
      severity: 'warning',
      shotId: shot.id,
      message: `容量已用 ${(longestUsage * 100).toFixed(0)}%，建议拆句或缩短`,
    });
  }
  const hasError = issues.some((issue) => issue.severity === 'error');
  const hasWarning = issues.some((issue) => issue.severity === 'warning');
  return {
    status: hasError ? 'overflow' : hasWarning ? 'tight' : 'fit',
    score: Math.max(0, Math.min(1, 1 - longestUsage)),
    usage,
    chars: { title, body, caption, onScreen },
    issues,
  };
}
