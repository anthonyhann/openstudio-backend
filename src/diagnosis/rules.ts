import type { DiagnosisIssue, DiagnosisShot, DiagnosisSource } from './contract.js';

export type DiagnosisIssueDraft = Omit<DiagnosisIssue, 'rank'>;

export type DiagnosisRuleInput = {
  source: DiagnosisSource;
  shots: DiagnosisShot[];
  transcript: { text: string; tokens: Array<{ text: string; start: number; end: number }> } | null;
  audio: {
    lufs: number | null;
    truePeak: number | null;
    silenceRatio: number;
    silenceWindows: Array<{ t0: number; t1: number }>;
  } | null;
};

function round(value: number) {
  return Math.round(value * 1000) / 1000;
}

function clock(value: number) {
  const seconds = Math.max(0, value);
  const minutes = Math.floor(seconds / 60);
  const whole = Math.floor(seconds % 60);
  const tenths = Math.floor((seconds % 1) * 10);
  return `${String(minutes).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${tenths}`;
}

function mean(values: number[]) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function stdev(values: number[]) {
  if (values.length < 2) return 0;
  const average = mean(values);
  return Math.sqrt(mean(values.map((value) => (value - average) ** 2)));
}

function shotLabel(shot: DiagnosisShot) {
  return `镜头 ${String(shot.index + 1).padStart(2, '0')}（${clock(shot.t0)}–${clock(shot.t1)}）`;
}

function issue(
  counter: { value: number },
  input: Omit<DiagnosisIssueDraft, 'id' | 'source'>,
): DiagnosisIssueDraft {
  counter.value += 1;
  return {
    id: `rule-${counter.value}`,
    source: 'rule',
    ...input,
  };
}

function shotAudioRange(shots: DiagnosisShot[]) {
  const values = shots
    .map((shot) => shot.audio?.meanDb)
    .filter((value): value is number => typeof value === 'number');
  return values.length ? Math.max(...values) - Math.min(...values) : 0;
}

function speechStats(shots: DiagnosisShot[]) {
  const spoken = shots.filter((shot) => shot.speech && shot.speech.chars > 0);
  const chars = spoken.reduce((sum, shot) => sum + (shot.speech?.chars ?? 0), 0);
  const duration = spoken.reduce((sum, shot) => sum + shot.duration, 0);
  return {
    chars,
    duration,
    charsPerSecond: duration > 0 ? chars / duration : 0,
    spokenShots: spoken.length,
  };
}

export function buildRuleIssues(input: DiagnosisRuleInput): DiagnosisIssueDraft[] {
  const issues: DiagnosisIssueDraft[] = [];
  const counter = { value: 0 };
  const shots = input.shots;
  if (!shots.length) return issues;
  const durations = shots.map((shot) => shot.duration);
  const averageDuration = mean(durations);
  const durationCv = averageDuration > 0 ? stdev(durations) / averageDuration : 0;
  const speech = speechStats(shots);
  const first = shots[0]!;
  const last = shots.at(-1)!;

  if (first.duration > 4.2) {
    issues.push(
      issue(counter, {
        severity: 'critical',
        dimension: 'structure',
        shotId: first.id,
        start: 0,
        end: round(Math.min(first.duration, 4.2)),
        title: '开场钩子起得太慢',
        evidence: `首个镜头持续 ${first.duration.toFixed(2)} 秒，${clock(0)}–${clock(first.duration)} 内没有切点或明确的视觉变化。`,
        problem: '观众在前 3 秒没有新的信息刺激，容易在钩子出现前划走。',
        fix: `把首镜压到 3.0–3.6 秒：在 1.0–1.4 秒切一次近景/证据图/大字卡，保留原第一句钩子，把解释句后移到第二个镜头。`,
        acceptance: '0–3 秒内至少有一次景别或信息层变化；首句钩子在 1.5 秒前完整出现。',
        estimatedMinutes: 20,
      }),
    );
  }

  const longest = [...shots].sort((a, b) => b.duration - a.duration)[0]!;
  if (longest.duration > 5.5 && (longest.motion.energy < 0.16 || longest.motion.preset === 'hold')) {
    issues.push(
      issue(counter, {
        severity: 'major',
        dimension: 'rhythm',
        shotId: longest.id,
        start: longest.t0,
        end: longest.t1,
        title: '长镜头停留过久',
        evidence: `${shotLabel(longest)} 持续 ${longest.duration.toFixed(2)} 秒，运动能量 ${longest.motion.energy.toFixed(2)}，没有推拉或内部动作。`,
        problem: '画面先于信息停住，观众会觉得拖，但又不一定说得清哪里拖。',
        fix: `把这一镜缩到 4.0–4.8 秒；如果台词不能删，就在 ${clock(longest.t0 + longest.duration * 0.55)} 插入一个 B-roll、推近 8–12% 或局部放大，并把后半句拆到下一镜。`,
        acceptance: '该镜不超过 5 秒，内部至少有一次可见变化；台词仍完整。',
        estimatedMinutes: 25,
      }),
    );
  }

  if (shots.length >= 4 && durationCv > 0.82) {
    const shortest = [...shots].sort((a, b) => a.duration - b.duration)[0]!;
    issues.push(
      issue(counter, {
        severity: 'major',
        dimension: 'rhythm',
        shotId: longest.id,
        start: round(Math.min(longest.t0, shortest.t0)),
        end: round(Math.max(longest.t1, shortest.t1)),
        title: '镜头时长忽长忽短，节奏不均',
        evidence: `平均镜头 ${averageDuration.toFixed(2)} 秒，标准差 ${stdev(durations).toFixed(2)} 秒，变异系数 ${durationCv.toFixed(2)}。最长 ${longest.duration.toFixed(2)} 秒，最短 ${shortest.duration.toFixed(2)} 秒。`,
        problem: '节奏没有形成可预期的推进，观众会在长镜处掉速、在短镜处来不及读信息。',
        fix: `先把 ${shotLabel(longest)} 缩到 ${Math.max(3.2, averageDuration * 1.25).toFixed(1)} 秒，再把 ${shotLabel(shortest)} 扩到 ${Math.max(1.0, averageDuration * 0.7).toFixed(1)} 秒；优先改这两处，不要全片平均化。`,
        acceptance: '相邻镜头时长差不超过 2.5 秒，最长镜不超过平均值的 1.5 倍。',
        estimatedMinutes: 30,
      }),
    );
  }

  const fastRun = shots.find((shot, index) => {
    const run = shots.slice(index, index + 3);
    return run.length === 3 && run.every((item) => item.duration < 1.05);
  });
  if (fastRun) {
    issues.push(
      issue(counter, {
        severity: 'major',
        dimension: 'rhythm',
        shotId: fastRun.id,
        start: fastRun.t0,
        end: round(shots[Math.min(shots.length - 1, fastRun.index + 2)]!.t1),
        title: '连续快切让信息来不及读',
        evidence: `从 ${clock(fastRun.t0)} 起连续 3 个镜头都短于 1.05 秒。`,
        problem: '字幕、证据和动作同时抢时间，观众只能看到“切”，看不到“变了什么”。',
        fix: `把这三镜合并成两镜：保留第一镜的钩子画面，把第 2、3 镜的信息并到 ${clock(fastRun.t0)}–${clock(shots[Math.min(shots.length - 1, fastRun.index + 2)]!.t1)} 的同一镜里，至少给 1.2 秒读完。`,
        acceptance: '这一窗口内不超过 2 个镜头，每个镜头至少 1.2 秒。',
        estimatedMinutes: 20,
      }),
    );
  }

  if (input.source.duration > 30 && shots.length < 5) {
    issues.push(
      issue(counter, {
        severity: 'major',
        dimension: 'structure',
        shotId: null,
        start: 0,
        end: round(input.source.duration),
        title: '镜头数不足，信息层次太薄',
        evidence: `${input.source.duration.toFixed(1)} 秒只有 ${shots.length} 个镜头，平均 ${averageDuration.toFixed(1)} 秒一镜。`,
        problem: '结构没有形成“钩子—展开—证据—收束”的层次，容易变成一段画面配一段话。',
        fix: '至少补到 7 个镜头：在开场、第一个证据、转折和结尾各加一个明确的景别变化；不要用无意义空镜凑数。',
        acceptance: '30 秒以上的片子至少有 7 个职责不同的镜头。',
        estimatedMinutes: 45,
      }),
    );
  }

  if (input.source.duration > 60 && averageDuration < 1.25) {
    issues.push(
      issue(counter, {
        severity: 'major',
        dimension: 'rhythm',
        shotId: null,
        start: 0,
        end: round(input.source.duration),
        title: '全片切得太碎',
        evidence: `${shots.length} 个镜头 / ${input.source.duration.toFixed(1)} 秒，平均 ${averageDuration.toFixed(2)} 秒一镜。`,
        problem: '镜头数很多但每个都没有停留，观众记不住任何一屏的信息。',
        fix: '先把相邻的 3–4 个快切合并成一个 2.5–3.5 秒的完整镜头，优先合并信息同属一组的镜头。',
        acceptance: '平均镜头时长回到 1.8 秒以上，关键证据镜至少 2.5 秒。',
        estimatedMinutes: 35,
      }),
    );
  }

  const textHeavy = shots
    .filter((shot) => shot.layout.textDensity > 0.26 || shot.layout.textBlockCount > 4)
    .sort((a, b) => b.layout.textDensity - a.layout.textDensity)[0];
  if (textHeavy) {
    issues.push(
      issue(counter, {
        severity: 'major',
        dimension: 'shot',
        shotId: textHeavy.id,
        start: textHeavy.t0,
        end: textHeavy.t1,
        title: '单镜文字量过载',
        evidence: `${shotLabel(textHeavy)} 有 ${textHeavy.layout.textBlockCount} 个文字块，文字密度 ${(textHeavy.layout.textDensity * 100).toFixed(1)}%。`,
        problem: '观众在镜头时长内读不完，字幕会变成背景噪音。',
        fix: '这一镜只保留一个主标题和一行解释；把第二行、注释或数据拆到下一个镜头。屏幕字控制在两组以内。',
        acceptance: '该镜文字块不超过 2 个，最长一行不超过 18 个中文字符。',
        estimatedMinutes: 20,
      }),
    );
  }

  const darkest = [...shots].sort((a, b) => a.meanLuma - b.meanLuma)[0]!;
  const brightest = [...shots].sort((a, b) => b.meanLuma - a.meanLuma)[0]!;
  const flattest = [...shots].sort((a, b) => a.contrast - b.contrast)[0]!;
  if (darkest.meanLuma < 0.08) {
    issues.push(
      issue(counter, {
        severity: 'major',
        dimension: 'visual',
        shotId: darkest.id,
        start: darkest.t0,
        end: darkest.t1,
        title: '镜头过暗，主体读不清',
        evidence: `${shotLabel(darkest)} 平均亮度 ${(darkest.meanLuma * 100).toFixed(1)}%，低于 8% 的可读线。`,
        problem: '手机小屏上主体和字幕会糊成一团。',
        fix: `把这镜整体提亮 12–18%，或者把主体后面加一块 10–15% 不透明度的暗色/亮色衬底；先只改 ${clock(darkest.t0)} 这一处，不要全片加亮。`,
        acceptance: '该镜主体边缘可辨，字幕与背景有足够对比。',
        estimatedMinutes: 15,
      }),
    );
  }
  if (brightest.meanLuma > 0.9) {
    issues.push(
      issue(counter, {
        severity: 'minor',
        dimension: 'visual',
        shotId: brightest.id,
        start: brightest.t0,
        end: brightest.t1,
        title: '镜头过曝，层次丢失',
        evidence: `${shotLabel(brightest)} 平均亮度 ${(brightest.meanLuma * 100).toFixed(1)}%。`,
        problem: '高光区域没有细节，画面会显得廉价。',
        fix: '把高光压回 5–10%，保留主体边缘；如果是白底，给主体加 1px 细边或轻投影。',
        acceptance: '高光区域仍能看到边缘或纹理。',
        estimatedMinutes: 10,
      }),
    );
  }
  if (flattest.contrast < 0.075) {
    issues.push(
      issue(counter, {
        severity: 'minor',
        dimension: 'visual',
        shotId: flattest.id,
        start: flattest.t0,
        end: flattest.t1,
        title: '画面发灰，缺少视觉重心',
        evidence: `${shotLabel(flattest)} 对比度 ${(flattest.contrast * 100).toFixed(1)}%，是全场最低。`,
        problem: '主体和背景没有分开，观众第一眼找不到该看哪里。',
        fix: '先做一次局部对比：主体提亮 6–10%，背景压暗 4–6%；或者把主体从中心挪开 5–8%，让负空间形成方向。',
        acceptance: '遮住字幕时，仍能一眼指出主体。',
        estimatedMinutes: 15,
      }),
    );
  }

  if (!input.source.hasAudio || !input.audio) {
    issues.push(
      issue(counter, {
        severity: 'critical',
        dimension: 'sound',
        shotId: null,
        start: 0,
        end: round(input.source.duration),
        title: '成片没有可用声音',
        evidence: '上传文件没有音频轨，或音频轨无法解析。',
        problem: '口播/音乐/音效缺失会让节奏判断失真，也不适合直接发布。',
        fix: '先补一条完整声音：口播优先，其次环境底噪和音乐；补完后重新跑一次诊断，重点看语音与镜头对位。',
        acceptance: '成片有连续音频轨，响度接近 -14 LUFS，声画时长一致。',
        estimatedMinutes: 60,
      }),
    );
  } else {
    if (input.audio.lufs !== null && input.audio.lufs < -20) {
      issues.push(
        issue(counter, {
          severity: 'major',
          dimension: 'sound',
          shotId: null,
          start: 0,
          end: round(input.source.duration),
          title: '整体响度偏低',
          evidence: `整体约 ${input.audio.lufs.toFixed(1)} LUFS，低于短视频常用的 -14 LUFS。`,
          problem: '手机外放时人声会被环境吞掉。',
          fix: '把整体响度提到 -14 LUFS 左右，真峰值控制在 -1 dBTP 以下；不要只拉高音乐，先把人声拉到可懂。',
          acceptance: '手机外放能听清每一句，响度接近 -14 LUFS。',
          estimatedMinutes: 15,
        }),
      );
    }
    const earlySilence = input.audio.silenceWindows.find(
      (window) => window.t0 < 15 && window.t1 - window.t0 > 2.2,
    );
    const longestSilence = [...input.audio.silenceWindows].sort(
      (a, b) => b.t1 - b.t0 - (a.t1 - a.t0),
    )[0];
    if (earlySilence || longestSilence) {
      const window = earlySilence ?? longestSilence!;
      issues.push(
        issue(counter, {
          severity: earlySilence ? 'major' : 'minor',
          dimension: 'sound',
          shotId: null,
          start: round(window.t0),
          end: round(window.t1),
          title: earlySilence ? '开场出现长静音' : '中段停顿时长过久',
          evidence: `${clock(window.t0)}–${clock(window.t1)} 有 ${(window.t1 - window.t0).toFixed(2)} 秒静音。`,
          problem: '停顿没有承担转场或强调作用，观众会以为视频卡住。',
          fix: `把这段静音压到 0.6–1.0 秒；如果需要停顿，就在这里加一个视觉落点（推近、字卡、音效），不要留空白。`,
          acceptance: '该处停顿不超过 1.0 秒，或有明确的视觉/音效事件承接。',
          estimatedMinutes: 10,
        }),
      );
    }
    const levelRange = shotAudioRange(shots);
    if (levelRange > 8) {
      const loudest = [...shots]
        .filter((shot) => typeof shot.audio?.meanDb === 'number')
        .sort((a, b) => (b.audio?.meanDb ?? -999) - (a.audio?.meanDb ?? -999))[0];
      const quietest = [...shots]
        .filter((shot) => typeof shot.audio?.meanDb === 'number')
        .sort((a, b) => (a.audio?.meanDb ?? 999) - (b.audio?.meanDb ?? 999))[0];
      if (loudest && quietest) {
        issues.push(
          issue(counter, {
            severity: 'major',
            dimension: 'sound',
            shotId: loudest.id,
            start: quietest.t0,
            end: loudest.t1,
            title: '镜头之间响度跳动',
            evidence: `最响 ${shotLabel(loudest)} 与最轻 ${shotLabel(quietest)} 的平均电平相差 ${levelRange.toFixed(1)} dB。`,
            problem: '观众需要不断调音量，情绪会被技术问题打断。',
            fix: `把 ${shotLabel(loudest)} 压 3–5 dB，把 ${shotLabel(quietest)} 提 2–4 dB；先让两处接近，再统一全片。`,
            acceptance: '相邻镜头平均电平差不超过 3 dB。',
            estimatedMinutes: 15,
          }),
        );
      }
    }
  }

  if (speech.chars > 0) {
    if (speech.charsPerSecond > 6.5) {
      const fastest = [...shots]
        .filter((shot) => shot.speech && shot.speech.chars > 0)
        .sort((a, b) => (b.speech?.charsPerSecond ?? 0) - (a.speech?.charsPerSecond ?? 0))[0]!;
      issues.push(
        issue(counter, {
          severity: 'major',
          dimension: 'sound',
          shotId: fastest.id,
          start: fastest.t0,
          end: fastest.t1,
          title: '语速过快，信息吃不住',
          evidence: `全片约 ${speech.charsPerSecond.toFixed(1)} 字/秒，最快 ${shotLabel(fastest)} 达到 ${fastest.speech!.charsPerSecond.toFixed(1)} 字/秒。`,
          problem: '观众来不及既听清又看画面，字幕会变成负担。',
          fix: `先把 ${shotLabel(fastest)} 的台词删掉 15–20% 的修饰词，或把这一镜延长 0.6–1.0 秒；目标全片降到 5.5–6.0 字/秒。`,
          acceptance: '最快镜头不超过 6.2 字/秒，关键句能听清。',
          estimatedMinutes: 20,
        }),
      );
    } else if (speech.charsPerSecond < 3.2) {
      issues.push(
        issue(counter, {
          severity: 'minor',
          dimension: 'sound',
          shotId: null,
          start: 0,
          end: round(input.source.duration),
          title: '语速偏慢，推进感不足',
          evidence: `全片约 ${speech.charsPerSecond.toFixed(1)} 字/秒，低于 3.2 字/秒。`,
          problem: '信息密度低，观众容易在句子之间失去注意力。',
          fix: '整体提速 8–12%，优先压缩句间停顿，不要删事实；把长句拆成两个短句。',
          acceptance: '语速回到 3.5–5.5 字/秒，句间停顿不超过 0.6 秒。',
          estimatedMinutes: 20,
        }),
      );
    }
    const fillerPattern = /(然后|就是|这个|那个|其实|可能|然后呢|对吧)/gu;
    const fillerMatches = input.transcript?.text.match(fillerPattern) ?? [];
    if (fillerMatches.length >= 5) {
      const fillerShot = shots
        .map((shot) => ({
          shot,
          count: (shot.speech?.text.match(fillerPattern) ?? []).length,
        }))
        .sort((a, b) => b.count - a.count)[0];
      if (fillerShot && fillerShot.count > 0) {
        issues.push(
          issue(counter, {
            severity: 'minor',
            dimension: 'copy',
            shotId: fillerShot.shot.id,
            start: fillerShot.shot.t0,
            end: fillerShot.shot.t1,
            title: '口头填充词偏多',
            evidence: `全片检测到 ${fillerMatches.length} 处填充词，最集中在 ${shotLabel(fillerShot.shot)}（${fillerShot.count} 处）。`,
            problem: '填充词会稀释判断句，让口播显得不自信。',
            fix: `先删 ${shotLabel(fillerShot.shot)} 里的“然后/就是/这个”，保留主谓宾；再用一次短停顿代替连接词。`,
            acceptance: '这一镜的填充词降到 0–1 处，句意不变。',
            estimatedMinutes: 10,
          }),
        );
      }
    }
  }

  const repeatedText = (() => {
    const counts = new Map<string, number>();
    for (const shot of shots) {
      for (const text of shot.text) {
        const clean = text.trim();
        if (clean.length >= 2) counts.set(clean, (counts.get(clean) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .filter(([, count]) => count >= Math.max(3, Math.ceil(shots.length * 0.5)))
      .sort((a, b) => b[1] - a[1])[0];
  })();
  if (repeatedText) {
    issues.push(
      issue(counter, {
        severity: 'minor',
        dimension: 'copy',
        shotId: null,
        start: 0,
        end: round(input.source.duration),
        title: '同一句屏幕字反复出现',
        evidence: `「${repeatedText[0]}」在 ${repeatedText[1]} 个镜头里重复出现。`,
        problem: '屏幕字没有推进，观众会把它当成装饰而不是信息。',
        fix: '保留开场一次，后面每次出现都换成当前句的关键词、数字或出处；同一句不要连续压三镜。',
        acceptance: '同一句屏幕字最多出现 2 次，且第二次承担新的信息职责。',
        estimatedMinutes: 10,
      }),
    );
  }

  const motionEnergies = shots.map((shot) => shot.motion.energy);
  const motionRange = motionEnergies.length
    ? Math.max(...motionEnergies) - Math.min(...motionEnergies)
    : 0;
  const audioRange = input.audio ? shotAudioRange(shots) : 0;
  if (motionRange < 0.1 && audioRange < 3 && shots.length >= 5) {
    const calm = [...shots].sort((a, b) => a.motion.energy - b.motion.energy)[0]!;
    issues.push(
      issue(counter, {
        severity: 'major',
        dimension: 'emotion',
        shotId: calm.id,
        start: calm.t0,
        end: calm.t1,
        title: '情绪曲线偏平，没有起伏',
        evidence: `全片运动能量差仅 ${motionRange.toFixed(2)}，镜头间电平差 ${audioRange.toFixed(1)} dB。`,
        problem: '每一镜都在同一个强度上，观众没有“被推一下”的时刻。',
        fix: `选 ${shotLabel(calm)} 做一次明确对比：在 ${clock(calm.t0 + calm.duration * 0.4)} 停 0.8 秒，然后推近 10–15% 或把音乐抽空一拍；只做这一处，不要全片加特效。`,
        acceptance: '至少有一个镜头与前后形成明显强弱对比，观众能指出“最重的一下”。',
        estimatedMinutes: 20,
      }),
    );
  }
  if (shots.length >= 4) {
    const averageMotion = mean(motionEnergies);
    const spike = shots.find(
      (shot, index) =>
        shot.motion.energy > averageMotion + stdev(motionEnergies) * 1.8 &&
        index > 0 &&
        index < shots.length - 1 &&
        (shots[index + 1]?.motion.energy ?? 0) < averageMotion * 0.55,
    );
    if (spike) {
      issues.push(
        issue(counter, {
          severity: 'minor',
          dimension: 'emotion',
          shotId: spike.id,
          start: spike.t0,
          end: spike.t1,
          title: '情绪高点后没有承接',
          evidence: `${shotLabel(spike)} 的运动能量 ${spike.motion.energy.toFixed(2)}，下一镜骤降。`,
          problem: '高点像突然结束，观众还没消化就被拉走。',
          fix: '在高点后保留 0.5–0.8 秒静止或慢推，再切下一镜；不要用另一个快切把情绪打断。',
          acceptance: '高点后至少有一个 0.5 秒以上的承接画面。',
          estimatedMinutes: 10,
        }),
      );
    }
  }

  if (last.duration < 1.2) {
    issues.push(
      issue(counter, {
        severity: 'minor',
        dimension: 'structure',
        shotId: last.id,
        start: last.t0,
        end: last.t1,
        title: '结尾没有停住',
        evidence: `最后一镜只有 ${last.duration.toFixed(2)} 秒。`,
        problem: '观众刚看到结论就被切断，情绪和记忆都落不下来。',
        fix: '把最后一镜延长到 1.2–1.8 秒；如果有片名/落版，让落版至少停 0.8 秒。',
        acceptance: '最后一个画面或落版至少停留 1.2 秒。',
        estimatedMinutes: 10,
      }),
    );
  }

  if (first.speech && first.speech.chars < 6) {
    issues.push(
      issue(counter, {
        severity: 'major',
        dimension: 'copy',
        shotId: first.id,
        start: first.t0,
        end: first.t1,
        title: '开场没有说话，钩子缺位',
        evidence: `${shotLabel(first)} 仅检测到 ${first.speech.chars} 个口播字。`,
        problem: '画面先走、信息没到，观众不知道为什么要继续看。',
        fix: '把第一句钩子提前到 0–0.8 秒；如果现在第一镜只有环境音，就在 1.0 秒前补一句 8–14 字的判断句。',
        acceptance: '0–1.5 秒内出现完整的第一句钩子。',
        estimatedMinutes: 15,
      }),
    );
  }

  return issues;
}
