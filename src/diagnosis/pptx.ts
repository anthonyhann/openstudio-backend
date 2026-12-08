import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import pptxgen from 'pptxgenjs';
import type { DiagnosisIssue, DiagnosisReport } from './contract.js';

type Slide = {
  background: unknown;
  addText: (text: string, options?: Record<string, unknown>) => Slide;
  addShape: (shape: string, options?: Record<string, unknown>) => Slide;
  addImage: (options: Record<string, unknown>) => Slide;
  addNotes: (notes: string) => Slide;
};
type Pptx = {
  layout: string;
  author: string;
  company: string;
  subject: string;
  title: string;
  ShapeType: { roundRect: string };
  addSlide: () => Slide;
  writeFile: (options: { fileName: string; compression?: boolean }) => Promise<string>;
};

const COLORS = {
  bg: '0B0D12',
  card: '151A23',
  ink: 'F6F2EA',
  muted: '9AA3B2',
  faint: '667085',
  accent: 'FF7A45',
  mint: '5EEAD4',
  line: '2A3140',
};

function clock(value: number) {
  const seconds = Math.max(0, value);
  const minutes = Math.floor(seconds / 60);
  const whole = Math.floor(seconds % 60);
  const tenths = Math.floor((seconds % 1) * 10);
  return `${String(minutes).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${tenths}`;
}

function shorten(value: string, max: number) {
  const chars = Array.from(value);
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : value;
}

function severityLabel(severity: DiagnosisIssue['severity']) {
  return severity === 'critical' ? '必须重做' : severity === 'major' ? '第一轮修' : '打磨项';
}

function shotOf(report: DiagnosisReport, shotId: string | null) {
  return shotId ? report.shots.find((shot) => shot.id === shotId) ?? null : null;
}

function issueKeyframe(report: DiagnosisReport, issue: DiagnosisIssue) {
  const shot = shotOf(report, issue.shotId);
  return (
    shot?.keyframes.find((keyframe) => keyframe.label === 'middle') ??
    shot?.keyframes[0] ??
    report.shots[0]?.keyframes.find((keyframe) => keyframe.label === 'middle') ??
    report.shots[0]?.keyframes[0] ??
    null
  );
}

function reportRelative(path: string) {
  return path.replace(/^diagnosis\//, '');
}

async function imageData(file: string) {
  const bytes = await fs.readFile(file);
  return `${file.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg'};base64,${bytes.toString('base64')}`;
}

export async function writeDiagnosisPptx(
  report: DiagnosisReport,
  diagnosisDir: string,
  output: string,
) {
  const pptx = new (pptxgen as unknown as new () => Pptx)();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.author = 'OpenStudio';
  pptx.company = 'OpenStudio';
  pptx.subject = 'Short film diagnosis';
  pptx.title = `${report.source.name} · OpenStudio Diagnosis`;
  const addText = (slide: Slide, text: string, options: Record<string, unknown>) =>
    slide.addText(text, { fontFace: 'Noto Sans CJK SC', lang: 'zh-CN', ...options });
  const ordered = [...report.issues].sort((a, b) => a.rank - b.rank);
  const firstThree = report.firstThree
    .map((id) => ordered.find((issue) => issue.id === id))
    .filter((issue): issue is DiagnosisIssue => Boolean(issue));

  const cover = pptx.addSlide();
  cover.background = { color: COLORS.bg };
  addText(cover, 'OPENSTUDIO / SHORT FILM DIAGNOSIS', {
    x: 0.55, y: 0.35, w: 8, h: 0.25, fontSize: 9, color: COLORS.accent,
  });
  addText(cover, report.source.name.replace(/\.[^.]+$/, ''), {
    x: 0.55, y: 0.78, w: 7.8, h: 1.2, fontSize: 30, bold: true, color: COLORS.ink, breakLine: false,
  });
  addText(cover, report.overall.verdict, {
    x: 0.55, y: 2.1, w: 7.1, h: 1.1, fontSize: 13, color: COLORS.muted, breakLine: false,
  });
  addText(cover, String(report.overall.score), {
    x: 0.55, y: 3.55, w: 1.8, h: 1.2, fontSize: 48, bold: true, color: COLORS.mint,
  });
  addText(
    cover,
    `综合可看性\n${report.shots.length} 镜 · ${report.source.duration.toFixed(1)}s\n${report.source.width}×${report.source.height}`,
    { x: 2.2, y: 3.8, w: 3.2, h: 1.1, fontSize: 10, color: COLORS.muted, breakLine: false },
  );
  addText(cover, '第一轮先改三处', {
    x: 8.75, y: 0.65, w: 3.9, h: 0.35, fontSize: 12, bold: true, color: COLORS.ink,
  });
  firstThree.forEach((issue, index) => {
    addText(cover, `0${index + 1}  ${clock(issue.start)}  ${shorten(issue.title, 18)}`, {
      x: 8.75, y: 1.2 + index * 0.75, w: 4.0, h: 0.26, fontSize: 9,
      color: COLORS.accent, bold: true,
    });
    addText(cover, shorten(issue.fix, 46), {
      x: 8.75, y: 1.48 + index * 0.75, w: 4.0, h: 0.42, fontSize: 8,
      color: COLORS.muted, breakLine: false,
    });
  });

  const plan = pptx.addSlide();
  plan.background = { color: COLORS.bg };
  addText(plan, '执行顺序', { x: 0.55, y: 0.35, w: 6, h: 0.45, fontSize: 20, bold: true, color: COLORS.ink });
  report.executionPlan.forEach((round, index) => {
    const y = 1.05 + index * 1.85;
    plan.addShape(pptx.ShapeType.roundRect, {
      x: 0.55, y, w: 3.95, h: 1.55, rectRadius: 0.08,
      fill: { color: COLORS.card }, line: { color: COLORS.line, width: 1 },
    });
    addText(plan, `ROUND ${round.round}`, {
      x: 0.75, y: y + 0.16, w: 1.2, h: 0.2, fontSize: 8, color: COLORS.mint, bold: true,
    });
    addText(plan, round.title, {
      x: 0.75, y: y + 0.42, w: 3.4, h: 0.28, fontSize: 12, bold: true, color: COLORS.ink,
    });
    addText(plan, shorten(round.action, 90), {
      x: 0.75, y: y + 0.75, w: 3.45, h: 0.38, fontSize: 8, color: COLORS.muted, breakLine: false,
    });
    addText(plan, shorten(round.acceptance, 64), {
      x: 0.75, y: y + 1.2, w: 3.45, h: 0.2, fontSize: 7, color: COLORS.faint,
    });
  });

  for (const issue of ordered) {
    const slide = pptx.addSlide();
    slide.background = { color: COLORS.bg };
    const keyframe = issueKeyframe(report, issue);
    if (keyframe) {
      const file = join(diagnosisDir, reportRelative(keyframe.file));
      const data = await imageData(file).catch(() => null);
      if (data) {
        slide.addImage({
          data,
          x: 0.55, y: 0.7, w: 4.6, h: 3.5,
          sizing: { type: 'contain', w: 4.6, h: 3.5 },
          altText: issue.title,
        });
      }
    }
    addText(
      slide,
      `#${issue.rank}  ${severityLabel(issue.severity)}  ·  ${issue.dimension.toUpperCase()}`,
      { x: 0.55, y: 0.3, w: 5, h: 0.25, fontSize: 8, color: COLORS.accent, bold: true },
    );
    addText(slide, issue.title, {
      x: 5.55, y: 0.55, w: 7.2, h: 0.55, fontSize: 19, bold: true, color: COLORS.ink, breakLine: false,
    });
    const shot = shotOf(report, issue.shotId);
    addText(
      slide,
      `${clock(issue.start)}–${clock(issue.end)}${shot ? ` · 镜头 ${String(shot.index + 1).padStart(2, '0')}` : ''}`,
      { x: 5.55, y: 1.12, w: 7.2, h: 0.25, fontSize: 9, color: COLORS.muted, fontFace: 'SF Mono' },
    );
    const blocks: Array<[string, string]> = [
      ['我看到', issue.evidence],
      ['为什么是问题', issue.problem],
      ['怎么改', issue.fix],
      ['改完验收', issue.acceptance],
    ];
    blocks.forEach(([label, value], index) => {
      addText(slide, label, {
        x: 5.55, y: 1.55 + index * 1.25, w: 7.2, h: 0.2, fontSize: 8, bold: true,
        color: label === '怎么改' ? COLORS.accent : COLORS.faint,
      });
      addText(slide, shorten(value, 220), {
        x: 5.55, y: 1.78 + index * 1.25, w: 7.2, h: 0.92, fontSize: 9,
        color: label === '怎么改' ? COLORS.ink : COLORS.muted, breakLine: false,
      });
    });
    slide.addNotes(
      `${issue.title}\n${issue.evidence}\n\n问题：${issue.problem}\n修改：${issue.fix}\n验收：${issue.acceptance}`,
    );
  }

  const shotsPerPage = 18;
  const ledgerPages = Math.max(1, Math.ceil(report.shots.length / shotsPerPage));
  for (let page = 0; page < ledgerPages; page++) {
    const ledger = pptx.addSlide();
    ledger.background = { color: COLORS.bg };
    addText(ledger, `镜头表${ledgerPages > 1 ? ` ${page + 1}/${ledgerPages}` : ''}`, {
      x: 0.55, y: 0.35, w: 6, h: 0.4, fontSize: 20, bold: true, color: COLORS.ink,
    });
    addText(ledger, '镜头表用于回查，不是修改顺序。先按第一轮三处改，再重跑诊断。', {
      x: 0.55, y: 0.82, w: 11.8, h: 0.3, fontSize: 9, color: COLORS.muted,
    });
    const rows = report.shots
      .slice(page * shotsPerPage, (page + 1) * shotsPerPage)
      .map(
        (shot) =>
          `${String(shot.index + 1).padStart(2, '0')}  ${clock(shot.t0)}–${clock(shot.t1)}  ${shot.duration.toFixed(1)}s  ${shot.motion.preset}  ${
            shot.audio?.meanDb !== null && shot.audio?.meanDb !== undefined
              ? `${shot.audio.meanDb.toFixed(1)}dB`
              : '—'
          }  ${shot.speech ? `${shot.speech.charsPerSecond.toFixed(1)}字/秒` : '—'}`,
      )
      .join('\n');
    addText(ledger, rows, {
      x: 0.55, y: 1.25, w: 12.1, h: 4.55, fontSize: 9, color: COLORS.muted,
      breakLine: false, fontFace: 'SF Mono',
    });
    addText(ledger, `SOURCE SHA-256 ${report.sourceSha256.slice(0, 20)}…  ·  ${report.generatedAt}`, {
      x: 0.55, y: 6.75, w: 12, h: 0.25, fontSize: 7, color: COLORS.faint, fontFace: 'SF Mono',
    });
  }

  await pptx.writeFile({ fileName: output, compression: true });
}
