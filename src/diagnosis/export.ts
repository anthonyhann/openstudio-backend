import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { DiagnosisIssue, DiagnosisReport } from './contract.js';
import { diagnosisHtml } from './report-html.js';
import { writeDiagnosisPptx } from './pptx.js';
import { renderHtmlToPdf } from '../render.js';
import type { ProjectStore } from '../project-store.js';
import { ensureDir, run } from '../util.js';

function clock(value: number) {
  const seconds = Math.max(0, value);
  const minutes = Math.floor(seconds / 60);
  const whole = Math.floor(seconds % 60);
  const tenths = Math.floor((seconds % 1) * 10);
  return `${String(minutes).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${tenths}`;
}

function narration(report: DiagnosisReport) {
  const ordered = [...report.issues].sort((a, b) => a.rank - b.rank);
  const firstThree = report.firstThree
    .map((id) => ordered.find((issue) => issue.id === id))
    .filter((issue): issue is DiagnosisIssue => Boolean(issue));
  const lines: string[] = [
    `这是《${report.source.name.replace(/\.[^.]+$/, '')}》的短片诊断。`,
    `全片 ${report.shots.length} 个镜头，${report.source.duration.toFixed(1)} 秒。`,
    `综合判断：${report.overall.verdict}`,
    '',
    '第一轮先改三处。',
  ];
  firstThree.forEach((issue, index) => {
    const shot = issue.shotId
      ? report.shots.find((item) => item.id === issue.shotId)
      : null;
    lines.push(
      `${index + 1}，${clock(issue.start)}，${shot ? `镜头 ${shot.index + 1}，` : ''}${issue.title}。`,
      `问题是：${issue.problem}`,
      `怎么改：${issue.fix}`,
      `验收：${issue.acceptance}`,
      '',
    );
  });
  lines.push('其余问题按报告里的执行顺序处理。');
  ordered
    .filter((issue) => !firstThree.some((first) => first.id === issue.id))
    .forEach((issue) => {
      lines.push(`${clock(issue.start)}，${issue.title}。修改：${issue.fix}`);
    });
  lines.push('先做第一轮，重跑诊断，再做第二轮。不要一次全改。');
  return lines.join('\n');
}

async function writeMp3(report: DiagnosisReport, diagnosisDir: string, output: string) {
  const script = narration(report);
  const scriptPath = join(diagnosisDir, 'diagnosis-script.txt');
  await fs.writeFile(scriptPath, script, { mode: 0o600 });
  const aiff = join(diagnosisDir, 'diagnosis.aiff');
  let voice = '';
  try {
    const { stdout } = await run('say', ['-v', '?'], { timeout: 15_000 });
    voice =
      stdout
        .split('\n')
        .map((line) => /^(\S+)\s+zh_(?:CN|TW|HK)\b/.exec(line)?.[1])
        .find((value): value is string => Boolean(value)) ?? '';
  } catch {
    throw new Error('macOS `say` is unavailable; MP3 diagnosis export requires it.');
  }
  try {
    if (voice) {
      await run('say', ['-v', voice, '-f', scriptPath, '-o', aiff], { timeout: 120_000 });
    } else {
      await run('say', ['-f', scriptPath, '-o', aiff], { timeout: 120_000 });
    }
    await run(
      'ffmpeg',
      ['-v', 'error', '-y', '-i', aiff, '-codec:a', 'libmp3lame', '-q:a', '4', output],
      { timeout: 180_000 },
    );
  } finally {
    await fs.rm(aiff, { force: true }).catch(() => undefined);
  }
}

export async function generateDiagnosisExports(
  store: ProjectStore,
  projectId: string,
  report: DiagnosisReport,
  formats: Array<'pdf' | 'pptx' | 'mp3'> = ['pdf', 'pptx', 'mp3'],
) {
  const root = store.path(projectId, 'diagnosis');
  const exportsDir = join(root, 'exports');
  await ensureDir(exportsDir);
  const htmlPath = join(root, 'report.html');
  await fs.writeFile(htmlPath, diagnosisHtml(report), { mode: 0o600 });
  const result: DiagnosisReport['exports'] = {
    status: 'ready',
    errors: [],
  };
  if (formats.includes('pdf')) {
    try {
      const file = join(exportsDir, 'diagnosis.pdf');
      await renderHtmlToPdf({ file: htmlPath, output: file });
      result.pdf = 'diagnosis/exports/diagnosis.pdf';
    } catch (error) {
      result.errors.push(`PDF: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (formats.includes('pptx')) {
    try {
      const file = join(exportsDir, 'diagnosis.pptx');
      await writeDiagnosisPptx(report, root, file);
      result.pptx = 'diagnosis/exports/diagnosis.pptx';
    } catch (error) {
      result.errors.push(`PPT: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (formats.includes('mp3')) {
    try {
      const file = join(exportsDir, 'diagnosis.mp3');
      await writeMp3(report, root, file);
      result.mp3 = 'diagnosis/exports/diagnosis.mp3';
    } catch (error) {
      result.errors.push(`MP3: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  result.status = result.errors.length
    ? result.pdf || result.pptx || result.mp3
      ? 'partial'
      : 'failed'
    : 'ready';
  return result;
}
