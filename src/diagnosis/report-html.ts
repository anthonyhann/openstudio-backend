import type { DiagnosisIssue, DiagnosisReport } from './contract.js';

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function clock(value: number) {
  const seconds = Math.max(0, value);
  const minutes = Math.floor(seconds / 60);
  const whole = Math.floor(seconds % 60);
  const tenths = Math.floor((seconds % 1) * 10);
  return `${String(minutes).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${tenths}`;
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

function issueLabel(issue: DiagnosisIssue, report: DiagnosisReport) {
  const shot = shotOf(report, issue.shotId);
  return `${clock(issue.start)}–${clock(issue.end)}${shot ? ` · 镜头 ${String(shot.index + 1).padStart(2, '0')}` : ''}`;
}

function severityLabel(severity: DiagnosisIssue['severity']) {
  return severity === 'critical' ? '必须重做' : severity === 'major' ? '第一轮修' : '打磨项';
}

export function diagnosisHtml(report: DiagnosisReport) {
  const ordered = [...report.issues].sort((a, b) => a.rank - b.rank);
  const firstThree = report.firstThree
    .map((id) => ordered.find((issue) => issue.id === id))
    .filter((issue): issue is DiagnosisIssue => Boolean(issue));
  const issueCards = ordered
    .map((issue) => {
      const keyframe = issueKeyframe(report, issue);
      const image = keyframe
        ? `<img src="${escapeHtml(reportRelative(keyframe.file))}" alt="">`
        : '<div class="no-image">NO FRAME</div>';
      return `<section class="issue ${issue.severity}">
        <div class="issue-head">
          <span class="rank">#${issue.rank}</span>
          <div class="issue-title">
            <h3>${escapeHtml(issue.title)}</h3>
            <div class="meta"><b>${escapeHtml(issueLabel(issue, report))}</b><span>${escapeHtml(issue.dimension)} · ${severityLabel(issue.severity)} · ${issue.source === 'agent' ? 'AI SEMANTIC' : 'RULE'}</span></div>
          </div>
        </div>
        <div class="issue-body">
          <figure>${image}</figure>
          <div class="issue-copy">
            <div><small>我看到</small><p>${escapeHtml(issue.evidence)}</p></div>
            <div><small>为什么是问题</small><p>${escapeHtml(issue.problem)}</p></div>
            <div class="fix"><small>怎么改</small><p>${escapeHtml(issue.fix)}</p></div>
            <div><small>改完验收</small><p>${escapeHtml(issue.acceptance)}</p></div>
          </div>
        </div>
      </section>`;
    })
    .join('');
  const shotRows = report.shots
    .map(
      (shot) => `<tr>
        <td>${String(shot.index + 1).padStart(2, '0')}</td>
        <td>${clock(shot.t0)}–${clock(shot.t1)}</td>
        <td>${shot.duration.toFixed(2)}s</td>
        <td>${escapeHtml(shot.motion.preset)} / ${shot.motion.energy.toFixed(2)}</td>
        <td>${shot.layout.textBlockCount} 块 · ${(shot.layout.textDensity * 100).toFixed(0)}%</td>
        <td>${shot.audio?.meanDb !== null && shot.audio?.meanDb !== undefined ? `${shot.audio.meanDb.toFixed(1)} dB` : '—'}</td>
        <td>${shot.speech ? `${shot.speech.charsPerSecond.toFixed(1)} 字/秒` : '—'}</td>
      </tr>`,
    )
    .join('');
  const firstThreeCards = firstThree
    .map(
      (issue, index) => `<div class="first-card">
        <span class="big">0${index + 1}</span>
        <small>${escapeHtml(issueLabel(issue, report))}</small>
        <b>${escapeHtml(issue.title)}</b>
        <p>${escapeHtml(issue.fix)}</p>
      </div>`,
    )
    .join('');
  const rounds = report.executionPlan
    .map(
      (round) => `<div class="round">
        <span>ROUND ${round.round}</span>
        <b>${escapeHtml(round.title)}</b>
        <p>${escapeHtml(round.action)}</p>
        <small>${escapeHtml(round.acceptance)}</small>
      </div>`,
    )
    .join('');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<style>
  @page { size: A4; margin: 0; }
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  html, body { margin: 0; background: #0B0D12; color: #F6F2EA; font-family: "PingFang SC","Noto Sans CJK SC","Helvetica Neue",Arial,sans-serif; }
  body { padding: 24px 28px 40px; }
  .cover { min-height: 250px; border: 1px solid #2A3140; border-radius: 18px; padding: 26px; background: radial-gradient(circle at 86% 8%, rgba(255,122,69,.24), transparent 35%), linear-gradient(145deg,#11151f,#090b10); }
  .eyebrow { color: #FF7A45; font: 10px "SF Mono",Menlo,monospace; letter-spacing: .18em; }
  h1 { margin: 14px 0 8px; font-size: 34px; line-height: 1.1; letter-spacing: -.04em; }
  .verdict { color: #B9C0CC; font-size: 15px; line-height: 1.65; max-width: 560px; }
  .score { display: flex; gap: 12px; margin-top: 20px; }
  .score b { font: 700 48px "SF Mono",monospace; color: #5EEAD4; line-height: 1; }
  .score span { color: #9AA3B2; font-size: 11px; line-height: 1.5; max-width: 220px; }
  .section { margin-top: 26px; }
  .section-title { display: flex; align-items: baseline; justify-content: space-between; border-bottom: 1px solid #2A3140; padding-bottom: 10px; }
  .section-title h2 { margin: 0; font-size: 18px; }
  .section-title small { color: #667085; font: 9px "SF Mono",monospace; letter-spacing: .14em; }
  .first-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 9px; margin-top: 12px; }
  .first-card { border: 1px solid #2A3140; border-radius: 11px; padding: 11px; background: #151A23; }
  .first-card .big { color: #FF7A45; font: 700 20px "SF Mono",monospace; }
  .first-card small { display: block; margin-top: 8px; color: #9AA3B2; font-size: 9px; }
  .first-card b { display: block; margin-top: 4px; font-size: 13px; line-height: 1.35; }
  .first-card p { margin: 7px 0 0; color: #B9C0CC; font-size: 10px; line-height: 1.55; }
  .issue { margin-top: 12px; border: 1px solid #2A3140; border-radius: 13px; padding: 12px; background: #151A23; break-inside: avoid; }
  .issue.critical { border-color: rgba(255,107,120,.55); }
  .issue.major { border-color: rgba(243,185,77,.35); }
  .issue-head { display: flex; gap: 10px; align-items: flex-start; }
  .rank { color: #FF7A45; font: 700 13px "SF Mono",monospace; }
  .issue-title h3 { margin: 0; font-size: 15px; }
  .meta { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 4px; color: #667085; font-size: 9px; }
  .meta b { color: #9AA3B2; font: 9px "SF Mono",monospace; }
  .issue-body { display: grid; grid-template-columns: 190px 1fr; gap: 12px; margin-top: 10px; }
  figure { margin: 0; height: 150px; border-radius: 8px; overflow: hidden; background: #0B0D12; border: 1px solid #2A3140; }
  figure img { width: 100%; height: 100%; object-fit: contain; }
  .no-image { display: flex; align-items: center; justify-content: center; height: 100%; color: #667085; font: 9px "SF Mono",monospace; }
  .issue-copy { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .issue-copy div { min-width: 0; }
  .issue-copy small { color: #667085; font-size: 8px; letter-spacing: .08em; }
  .issue-copy p { margin: 3px 0 0; color: #C6CCD6; font-size: 10px; line-height: 1.55; }
  .issue-copy .fix { border-left: 2px solid #FF7A45; padding-left: 8px; }
  .issue-copy .fix p { color: #F6F2EA; }
  .rounds { display: grid; grid-template-columns: repeat(3, 1fr); gap: 9px; margin-top: 12px; }
  .round { border: 1px solid #2A3140; border-radius: 10px; padding: 10px; background: #11151f; }
  .round span { color: #5EEAD4; font: 9px "SF Mono",monospace; letter-spacing: .1em; }
  .round b { display: block; margin-top: 7px; font-size: 12px; }
  .round p { margin: 5px 0; color: #B9C0CC; font-size: 9px; line-height: 1.5; }
  .round small { color: #667085; font-size: 8px; line-height: 1.45; }
  table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 9px; }
  th, td { text-align: left; border-bottom: 1px solid #232936; padding: 6px 5px; }
  th { color: #667085; font-weight: 500; }
  td { color: #B9C0CC; }
  .footer { margin-top: 26px; border-top: 1px solid #2A3140; padding-top: 10px; color: #667085; font-size: 8px; line-height: 1.6; }
  @media print { .issue { break-inside: avoid; } .section-title { break-after: avoid; } }
</style></head><body>
  <section class="cover">
    <div class="eyebrow">OPENSTUDIO / SHORT FILM DIAGNOSIS</div>
    <h1>${escapeHtml(report.source.name.replace(/\.[^.]+$/, ''))}</h1>
    <div class="verdict">${escapeHtml(report.overall.verdict)}</div>
    <div class="score"><b>${report.overall.score}</b><span>综合可看性<br>${report.shots.length} 镜 · ${report.source.duration.toFixed(1)}s · ${report.source.width}×${report.source.height}</span></div>
  </section>
  <section class="section">
    <div class="section-title"><h2>第一轮先改三处</h2><small>ROUND 1 / TOP 3</small></div>
    <div class="first-grid">${firstThreeCards}</div>
  </section>
  <section class="section">
    <div class="section-title"><h2>执行顺序</h2><small>EXECUTION ORDER</small></div>
    <div class="rounds">${rounds}</div>
  </section>
  <section class="section">
    <div class="section-title"><h2>完整问题清单</h2><small>${report.issues.length} FINDINGS</small></div>
    ${issueCards}
  </section>
  <section class="section">
    <div class="section-title"><h2>镜头表</h2><small>SHOT LEDGER</small></div>
    <table><thead><tr><th>#</th><th>范围</th><th>时长</th><th>运动</th><th>文字</th><th>电平</th><th>语速</th></tr></thead><tbody>${shotRows}</tbody></table>
  </section>
  <div class="footer">方案 SHA-256 ${report.sourceSha256.slice(0, 16)}… · 生成于 ${escapeHtml(report.generatedAt)} · 诊断只基于上传文件与本地可测证据；所有修改仍需人工复核。</div>
</body></html>`;
}
