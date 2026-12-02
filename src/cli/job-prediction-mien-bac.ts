import { connectDatabase, disconnectDatabase } from '../config/database';
import { LotteryResultMienBacModel } from '../models/LotteryResult';
import { getEmailConfigStatus, sendEmail } from '../services/email.service';
import {
  getMienBacLast2PredictionTrendBlend,
  PredictionTarget,
  predictMienBacNumbers,
} from '../services/mien-bac-prediction.service';
import { getMienBacMissingHeadFollowUp } from '../services/mien-bac-missing-head-follow-up.service';
import { getMienBacDaSoPrediction, MienBacDaSoPrediction } from '../services/mien-bac-da-so.service';
import { saveMienBacDaSoSnapshot } from '../services/da-so-snapshot.service';
import { saveMienBacLast2PredictionSnapshot } from '../services/prediction-snapshot.service';
import { MIEN_BAC_LAST2_PREDICTION_SNAPSHOT_VERSION } from '../services/prediction-learning-weight.service';
import {
  DEFAULT_MIEN_BAC_TRANSITION_CONFIG,
  MIEN_BAC_TRANSITION_FORMULA,
  MIEN_BAC_TRANSITION_MODEL_VERSION,
  MienBacTransitionPredictionRow,
  MienBacTransitionConfig,
  TRANSITION_MULTI_HIT_AVERAGE_Z_THRESHOLD,
  TRANSITION_MULTI_HIT_TOP1_TOP2_THRESHOLD,
  TRANSITION_MULTI_HIT_TOP1_TOP5_THRESHOLD,
  buildMienBacTransitionMultiHitSignal,
  predictMienBacTransitionMatrix,
} from '../services/mien-bac-transition-matrix.service';
import { saveMienBacTransitionSnapshot } from '../services/mien-bac-transition-snapshot.service';
import { getLatestMienBacTransitionConfig } from '../services/mien-bac-transition-learning.service';
import { assertDateString, getVietnamDateString } from '../utils/date';
import { logger } from '../utils/logger';

const DEFAULT_PREDICTION_TOP = 5;
const DEFAULT_AUXILIARY_TOP = 5;
const DEFAULT_MISSING_HEAD_TOP = 5;

function option(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function parseTarget(value: string | undefined): PredictionTarget {
  if (!value || value === 'last2') return 'last2';
  if (value === 'last3') return 'last3';
  throw new Error('Target must be last2 or last3.');
}

async function main(): Promise<void> {
  const target = parseTarget(option('target') ?? process.env.PREDICTION_TARGET);
  const historyDays = Number(option('history-days') ?? process.env.PREDICTION_HISTORY_DAYS ?? 365);
  const top = Number(option('top') ?? process.env.PREDICTION_TOP ?? DEFAULT_PREDICTION_TOP);
  const trendRecentDays = Number(option('trend-recent-days') ?? process.env.PREDICTION_TREND_RECENT_DAYS ?? 30);
  const trendBaselineDays = Number(option('trend-baseline-days') ?? process.env.PREDICTION_TREND_BASELINE_DAYS ?? 90);
  const blendPredictionTop = Number(option('blend-prediction-top') ?? process.env.PREDICTION_BLEND_PREDICTION_TOP ?? 20);
  const blendTrendTop = Number(option('blend-trend-top') ?? process.env.PREDICTION_BLEND_TREND_TOP ?? 20);
  const blendTop = Number(option('blend-top') ?? process.env.PREDICTION_BLEND_TOP ?? top);
  const missingHeadTop = Number(option('missing-head-top') ?? process.env.PREDICTION_MISSING_HEAD_TOP ?? DEFAULT_MISSING_HEAD_TOP);
  const predictionDate = getVietnamDateString();
  const configuredTargetDate = option('target-date')?.trim() || process.env.PREDICTION_TARGET_DATE?.trim();
  const targetDate = configuredTargetDate || shiftDate(predictionDate, 1);
  assertDateString(targetDate);
  const vietnamTime = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date());
  if (targetDate < predictionDate || (targetDate === predictionDate && vietnamTime >= '18:15')) {
    throw new Error(`Cannot publish an XSMB prediction after the draw has started: ${targetDate}`);
  }

  if (!Number.isInteger(historyDays) || historyDays <= 0) {
    throw new Error('history-days must be a positive integer.');
  }

  if (!Number.isInteger(top) || top <= 0) {
    throw new Error('top must be a positive integer.');
  }

  for (const [name, value] of [
    ['trend-recent-days', trendRecentDays],
    ['trend-baseline-days', trendBaselineDays],
    ['blend-prediction-top', blendPredictionTop],
    ['blend-trend-top', blendTrendTop],
    ['blend-top', blendTop],
    ['missing-head-top', missingHeadTop],
  ] as const) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`${name} must be a positive integer.`);
    }
  }

  await connectDatabase();
  if (await LotteryResultMienBacModel.exists({ province: 'xsmb', date: { $gte: targetDate } })) {
    throw new Error(`XSMB result history already reaches ${targetDate}; prediction publication is blocked.`);
  }
  const rows = await predictMienBacNumbers({ target, targetDate, historyDays, top });
  const blendRows =
    target === 'last2'
      ? await getMienBacLast2PredictionTrendBlend({
          targetDate,
          historyDays,
          predictionTop: blendPredictionTop,
          recentDays: trendRecentDays,
          baselineDays: trendBaselineDays,
          trendTop: blendTrendTop,
          top: blendTop,
        })
      : [];
  const missingHeadRows = await getMissingHeadRows(missingHeadTop);
  const daSo = target === 'last2' ? await getDaSoPrediction(historyDays) : undefined;
  const transitionPrediction = target === 'last2'
    ? await getTransitionPrediction(historyDays, targetDate, top)
    : undefined;
  const transitionRows = transitionPrediction?.rows ?? [];
  const transitionConfig = transitionPrediction?.config ?? DEFAULT_MIEN_BAC_TRANSITION_CONFIG;

  if (rows.length === 0) {
    logger.warn('No Mien Bac prediction rows found', { target, historyDays, top });
    return;
  }

  if (target === 'last2') {
    await saveMienBacLast2PredictionSnapshot({
      predictionDate,
      targetDate,
      kind: 'prediction',
      modelVersion: MIEN_BAC_LAST2_PREDICTION_SNAPSHOT_VERSION,
      rows: rows.map((row) => ({
        rank: row.rank,
        number: row.number,
        predictionScore: row.score,
        trendScore: '-',
        combinedScore: row.score,
        source: 'prediction',
      })),
    });
  }

  if (blendRows.length > 0) {
    await saveMienBacLast2PredictionSnapshot({
      predictionDate,
      targetDate,
      kind: 'blend',
      rows: blendRows.map((row) => ({
        rank: row.rank,
        number: row.number,
        predictionScore: row.predictionScore,
        trendScore: row.trendScore,
        combinedScore: row.combinedScore,
        source: row.source,
      })),
    });
  }
  if (missingHeadRows.length > 0) {
    console.log('Mien Bac Missing Head Follow-up');
    console.table(missingHeadRows);
  }
  if (daSo) {
    await saveDaSoSnapshot(targetDate, daSo, predictionDate);
    console.log('Da So - Selected 5 Numbers (reference only)');
    console.table(daSo.numbers);
    console.log('Da So - Ranked Pairs');
    console.table(daSo.pairs);
    console.log(`Formula: ${daSo.formula}`);
  }
  if (transitionRows.length > 0) {
    await saveTransitionSnapshot(predictionDate, targetDate, transitionRows, transitionConfig);
    const multiHitSignal = buildMienBacTransitionMultiHitSignal(transitionRows, transitionConfig);
    console.log('Prediction + Transition Matrix - Experimental Reference Only');
    console.table(transitionRows);
    console.log(`Formula: ${MIEN_BAC_TRANSITION_FORMULA}`);
    console.log('Transition Multi-hit Signal >=2 - Experimental Reference Only');
    console.table([multiHitSignal]);
    console.log(multiHitSignal.conclusion);
    console.log('Transition PLAY Filter - Experimental Reference Only');
    console.table([multiHitSignal.experimentalPlayFilter]);
  }

  logger.info('Mien Bac prediction completed', {
    target,
    historyDays,
    top,
    bestNumber: rows[0].number,
    bestScore: rows[0].score,
    predictionDate,
    targetDate,
    blendRows: blendRows.length,
    missingHeadRows: missingHeadRows.length,
    daSoPairs: daSo?.pairs.length ?? 0,
    transitionRows: transitionRows.length,
  });

  const emailStatus = getEmailConfigStatus();
  if (!emailStatus.configured) {
    logger.warn('Email is not configured. Skipping Mien Bac prediction email.', { missing: emailStatus.missing });
    return;
  }

  const emailTitle = `Dự đoán XSMB hoàn tất. Số xếp hạng cao nhất: ${rows[0].number}`;
  await sendEmail({
    subject: `[LotoAI] Dự đoán XSMB ngày ${targetDate}: ${rows[0].number}`,
    text: buildPredictionEmailText(emailTitle, predictionDate, targetDate, target, historyDays, missingHeadRows, daSo, transitionRows, transitionConfig),
    html: buildPredictionEmailHtml(emailTitle, predictionDate, targetDate, target, historyDays, missingHeadRows, daSo, transitionRows, transitionConfig),
  });
  logger.info('Mien Bac prediction email sent successfully.');
}

async function getMissingHeadRows(topPerHead: number): ReturnType<typeof getMienBacMissingHeadFollowUp> {
  try {
    return await getMienBacMissingHeadFollowUp({ topPerHead });
  } catch (error) {
    logger.warn('Mien Bac missing head follow-up skipped', { error: error instanceof Error ? error.message : String(error) });
    return [];
  }
}

async function getDaSoPrediction(historyDays: number): Promise<MienBacDaSoPrediction | undefined> {
  try {
    return await getMienBacDaSoPrediction({ historyDays, numberTop: 5, candidatePool: 20, pairTop: 10 });
  } catch (error) {
    logger.warn('Mien Bac da so prediction skipped', { error: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
}

async function getTransitionPrediction(
  historyDays: number,
  targetDate: string,
  top: number,
): Promise<{ rows: MienBacTransitionPredictionRow[]; config: MienBacTransitionConfig } | undefined> {
  try {
    const config = await getLatestMienBacTransitionConfig();
    const rows = await predictMienBacTransitionMatrix({ historyDays, targetDate, top, config });
    return { rows, config };
  } catch (error) {
    logger.warn('Mien Bac transition matrix prediction skipped', {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

async function saveTransitionSnapshot(
  predictionDate: string,
  targetDate: string,
  rows: MienBacTransitionPredictionRow[],
  config: MienBacTransitionConfig,
): Promise<void> {
  try {
    await saveMienBacTransitionSnapshot({ predictionDate, targetDate, rows, config });
  } catch (error) {
    logger.warn('Mien Bac transition matrix snapshot save skipped', {
      targetDate,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function saveDaSoSnapshot(
  targetDate: string,
  prediction: MienBacDaSoPrediction,
  predictionDate: string,
): Promise<void> {
  try {
    await saveMienBacDaSoSnapshot(targetDate, prediction, predictionDate);
  } catch (error) {
    logger.warn('Mien Bac da so snapshot save skipped', {
      targetDate,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

const TRANSITION_EMAIL_LABELS = {
  'STRONG': 'Mạnh',
  'FAIR': 'Khá',
  'NORMAL': 'Bình thường',
  'QUALIFIES': 'Đạt',
  'WATCH': 'Theo dõi',
  'SKIP': 'Bỏ qua',
  'PLAY': 'Đạt điều kiện',
  'Enabled': 'Đang bật',
  'Disabled (lambda=0)': 'Đã tắt (lambda=0)',
} as const;

function describeTransitionSignal(
  signal: ReturnType<typeof buildMienBacTransitionMultiHitSignal> | undefined,
  lambda: number,
): string {
  if (!signal) return '';
  if (lambda === 0) return 'Ma trận chuyển tiếp đang tắt nên phần dư không ảnh hưởng đến điểm cuối.';
  if (signal.level === 'STRONG') return 'Tín hiệu mạnh. Cả ba điều kiện tham khảo đều đạt.';
  if (signal.level === 'FAIR') return 'Tín hiệu khá. Hai điều kiện tham khảo đạt.';
  return 'Tín hiệu bình thường. Có ít hơn hai điều kiện tham khảo đạt.';
}

function buildPredictionEmailText(
  emailTitle: string,
  predictionDate: string,
  targetDate: string,
  target: PredictionTarget,
  historyDays: number,
  missingHeadRows: Awaited<ReturnType<typeof getMienBacMissingHeadFollowUp>>,
  daSo: MienBacDaSoPrediction | undefined,
  transitionRows: MienBacTransitionPredictionRow[],
  transitionConfig: MienBacTransitionConfig,
): string {
  const transitionMultiHitSignal = transitionRows.length > 0
    ? buildMienBacTransitionMultiHitSignal(transitionRows, transitionConfig)
    : undefined;
  const header = [
    emailTitle,
    `Ngày lập dự đoán: ${predictionDate}`,
    `Ngày mở thưởng: ${targetDate}`,
    `Loại dự đoán: ${target === 'last2' ? 'Hai số cuối' : 'Ba số cuối'}`,
    `Số ngày lịch sử: ${historyDays}`,
    '',
  ];
  const missingHeadHeader = missingHeadRows.length > 0 ? ['', 'Theo dõi đầu số vắng XSMB', ''] : [];
  const missingHeadBody = missingHeadRows.map((row) =>
    [
      `Đầu vắng: ${row.missingHead}`,
      `#${row.rank}`,
      `Số: ${row.number}`,
      `Số lần: ${row.count}`,
      `Số kỳ trúng/tổng số kỳ: ${row.hitDays}/${row.eventDays}`,
      `Tỷ lệ trúng: ${row.hitRate}`,
      `Ngày gần nhất: ${row.latestDate}`,
    ].join(' | '),
  );
  const daSoBody = daSo
    ? [
        '',
        'Đá số — Chỉ để tham khảo',
        `Các số đã chọn: ${daSo.numbers.map((row) => row.number).join(', ')}`,
        `Công thức: ${daSo.formula}`,
        'Kết quả kiểm thử thay đổi theo giai đoạn. Điểm xếp hạng không phải xác suất trúng.',
        ...daSo.pairs.map((row) => `#${row.rank} | Cặp: ${row.pair} | Điểm: ${row.score} | Điểm từng số: ${row.individualScore} | Đồng xuất hiện: ${row.coOccurrenceScore} | Đồng xuất hiện gần đây: ${row.recentCoOccurrenceScore} | Hệ số liên kết: ${row.associationLift} | Tỷ lệ ước tính: ${row.estimatedPairRate}`),
      ]
    : [];
  const transitionBody = transitionRows.length > 0
    ? [
        '',
        'Dự đoán với ma trận chuyển tiếp — Thử nghiệm, chỉ để tham khảo',
        `Phiên bản mô hình: ${MIEN_BAC_TRANSITION_MODEL_VERSION}`,
        `Công thức: ${MIEN_BAC_TRANSITION_FORMULA}`,
        `Cấu hình: alpha=${transitionConfig.priorStrength} | Số cạnh tối đa: ${transitionConfig.topEdges} | Độ trễ: ${transitionConfig.lags.join(',')} | Trọng số độ trễ: ${transitionConfig.lagWeights.join(',')} | lambda=${transitionConfig.lambda}`,
        'Ma trận chuyển tiếp dùng cấu hình và kết quả đánh giá riêng.',
        ...transitionRows.map((row) => `#${row.rank} | Số: ${row.number} | Số kỳ chưa xuất hiện: ${row.drawsSinceLastSeen} | Điểm cuối: ${row.finalScore} | Điểm cơ sở: ${row.baseScore} | Điểm Z cơ sở: ${row.baseZScore} | Phần dư chuyển tiếp: ${row.transitionResidual} | Điểm Z chuyển tiếp: ${row.transitionZScore} | Số cạnh hỗ trợ: ${row.supportingEdges} | Số kỳ lịch sử: ${row.historyDraws}`),
        '',
        'Tín hiệu trúng từ 2 số — Thử nghiệm, chỉ để tham khảo',
        `Mức tín hiệu: ${TRANSITION_EMAIL_LABELS[transitionMultiHitSignal?.level ?? 'NORMAL']}`,
        `Trạng thái bộ lọc: ${TRANSITION_EMAIL_LABELS[transitionMultiHitSignal?.filterStatus ?? 'SKIP']}`,
        `Số điều kiện đạt: ${transitionMultiHitSignal?.conditionsPassed}/3`,
        `Chênh lệch hạng 1 và 5: ${transitionMultiHitSignal?.top1Top5Spread} (ngưỡng tham khảo > ${TRANSITION_MULTI_HIT_TOP1_TOP5_THRESHOLD})`,
        `Chênh lệch hạng 1 và 2: ${transitionMultiHitSignal?.top1Top2Gap} (ngưỡng tham khảo > ${TRANSITION_MULTI_HIT_TOP1_TOP2_THRESHOLD})`,
        `Điểm Z chuyển tiếp trung bình: ${transitionMultiHitSignal?.averageTransitionZ} (ngưỡng tham khảo > ${TRANSITION_MULTI_HIT_AVERAGE_Z_THRESHOLD})`,
        `Đóng góp của ma trận: ${TRANSITION_EMAIL_LABELS[transitionMultiHitSignal?.transitionContribution ?? 'Disabled (lambda=0)']}`,
        describeTransitionSignal(transitionMultiHitSignal, transitionConfig.lambda),
        'Tín hiệu thử nghiệm này không bảo đảm trúng từ 2 số.',
        '',
        'Bộ lọc chọn kỳ — Thử nghiệm, chỉ để tham khảo',
        `Trạng thái chọn kỳ: ${TRANSITION_EMAIL_LABELS[transitionMultiHitSignal?.experimentalPlayFilter.status ?? 'SKIP']}`,
        `Chênh lệch hạng 1 và 5 đạt ngưỡng: ${transitionMultiHitSignal?.experimentalPlayFilter.spreadPassed ? 'Có' : 'Không'} (> ${TRANSITION_MULTI_HIT_TOP1_TOP5_THRESHOLD})`,
        `Chênh lệch hạng 1 và 2 đạt ngưỡng: ${transitionMultiHitSignal?.experimentalPlayFilter.gapPassed ? 'Có' : 'Không'} (> ${TRANSITION_MULTI_HIT_TOP1_TOP2_THRESHOLD})`,
        `Điểm Z chuyển tiếp trung bình trong ngưỡng: ${transitionMultiHitSignal?.experimentalPlayFilter.transitionZNotOverheated ? 'Có' : 'Không'} (<= ${TRANSITION_MULTI_HIT_AVERAGE_Z_THRESHOLD})`,
        transitionMultiHitSignal?.experimentalPlayFilter.status === 'PLAY' ? 'Kỳ này đạt cả ba điều kiện của bộ lọc.' : 'Kỳ này chưa đạt đủ ba điều kiện của bộ lọc.',
        'Bộ lọc thử nghiệm dùng dữ liệu lịch sử và không bảo đảm trúng.',
      ]
    : [];

  return [
    ...header,
    ...missingHeadHeader,
    ...missingHeadBody,
    ...daSoBody,
    ...transitionBody,
  ].join('\n');
}

function buildPredictionEmailHtml(
  emailTitle: string,
  predictionDate: string,
  targetDate: string,
  target: PredictionTarget,
  historyDays: number,
  missingHeadRows: Awaited<ReturnType<typeof getMienBacMissingHeadFollowUp>>,
  daSo: MienBacDaSoPrediction | undefined,
  transitionRows: MienBacTransitionPredictionRow[],
  transitionConfig: MienBacTransitionConfig,
): string {
  const transitionMultiHitSignal = transitionRows.length > 0
    ? buildMienBacTransitionMultiHitSignal(transitionRows, transitionConfig)
    : undefined;
  const missingHeadTableRows = missingHeadRows
    .map(
      (row) => `<tr>
        <td>${escapeHtml(row.missingHead)}</td>
        <td>${escapeHtml(String(row.rank))}</td>
        <td><strong>${escapeHtml(row.number)}</strong></td>
        <td>${escapeHtml(String(row.count))}</td>
        <td>${escapeHtml(String(row.hitDays))}</td>
        <td>${escapeHtml(String(row.eventDays))}</td>
        <td>${escapeHtml(row.hitRate)}</td>
        <td>${escapeHtml(row.latestDate)}</td>
      </tr>`,
    )
    .join('');
  const missingHeadSection =
    missingHeadRows.length > 0
      ? `<h3>Theo dõi đầu số vắng XSMB</h3>
    <table border="1" cellpadding="6" cellspacing="0">
      <thead>
        <tr>
          <th>Đầu số vắng</th>
          <th>Hạng</th>
          <th>Số</th>
          <th>Số lần</th>
          <th>Số kỳ trúng</th>
          <th>Số kỳ có đầu vắng</th>
          <th>Tỷ lệ trúng</th>
          <th>Ngày gần nhất</th>
        </tr>
      </thead>
      <tbody>${missingHeadTableRows}</tbody>
    </table>`
      : '';
  const daSoSection = daSo
    ? `<h3>Đá số — Chỉ để tham khảo</h3>
    <p>Các số đã chọn: <strong>${escapeHtml(daSo.numbers.map((row) => row.number).join(', '))}</strong><br>
    Công thức: ${escapeHtml(daSo.formula)}<br>
    Kết quả kiểm thử thay đổi theo giai đoạn. Điểm xếp hạng không phải xác suất trúng.</p>
    <table border="1" cellpadding="6" cellspacing="0"><thead><tr><th>Hạng</th><th>Cặp</th><th>Điểm</th><th>Điểm từng số</th><th>Đồng xuất hiện</th><th>Gần đây</th><th>Hệ số liên kết</th><th>Tỷ lệ ước tính</th></tr></thead>
    <tbody>${daSo.pairs.map((row) => `<tr><td>${row.rank}</td><td><strong>${escapeHtml(row.pair)}</strong></td><td>${row.score}</td><td>${row.individualScore}</td><td>${row.coOccurrenceScore}</td><td>${row.recentCoOccurrenceScore}</td><td>${row.associationLift}</td><td>${row.estimatedPairRate}</td></tr>`).join('')}</tbody></table>`
    : '';
  const transitionSection = transitionRows.length > 0
    ? `<h3>Dự đoán với ma trận chuyển tiếp — Thử nghiệm, chỉ để tham khảo</h3>
    <p><strong>Phiên bản mô hình:</strong> ${escapeHtml(MIEN_BAC_TRANSITION_MODEL_VERSION)}<br>
    <strong>Công thức:</strong> ${escapeHtml(MIEN_BAC_TRANSITION_FORMULA)}<br>
    <strong>Cấu hình:</strong> alpha=${transitionConfig.priorStrength}, Số cạnh tối đa: ${transitionConfig.topEdges}, Độ trễ: ${transitionConfig.lags.join(',')}, Trọng số độ trễ: ${transitionConfig.lagWeights.join(',')}, lambda=${transitionConfig.lambda}<br>
    Ma trận chuyển tiếp dùng cấu hình và kết quả đánh giá riêng.</p>
    <table border="1" cellpadding="6" cellspacing="0">
      <thead><tr><th>Hạng</th><th>Số</th><th>Số kỳ chưa xuất hiện</th><th>Điểm cuối</th><th>Điểm cơ sở</th><th>Điểm Z cơ sở</th><th>Phần dư chuyển tiếp</th><th>Điểm Z chuyển tiếp</th><th>Số cạnh hỗ trợ</th><th>Số kỳ lịch sử</th></tr></thead>
      <tbody>${transitionRows.map((row) => `<tr><td>${row.rank}</td><td><strong>${escapeHtml(row.number)}</strong></td><td>${row.drawsSinceLastSeen}</td><td>${escapeHtml(row.finalScore)}</td><td>${escapeHtml(row.baseScore)}</td><td>${escapeHtml(row.baseZScore)}</td><td>${escapeHtml(row.transitionResidual)}</td><td>${escapeHtml(row.transitionZScore)}</td><td>${row.supportingEdges}</td><td>${row.historyDraws}</td></tr>`).join('')}</tbody>
    </table>
    <h4>Tín hiệu trúng từ 2 số — Thử nghiệm, chỉ để tham khảo</h4>
    <p><strong>Mức tín hiệu:</strong> ${escapeHtml(TRANSITION_EMAIL_LABELS[transitionMultiHitSignal?.level ?? 'NORMAL'])}<br>
    <strong>Trạng thái bộ lọc:</strong> ${escapeHtml(TRANSITION_EMAIL_LABELS[transitionMultiHitSignal?.filterStatus ?? 'SKIP'])}<br>
    <strong>Số điều kiện đạt:</strong> ${transitionMultiHitSignal?.conditionsPassed ?? 0}/3<br>
    <strong>Chênh lệch hạng 1 và 5:</strong> ${escapeHtml(transitionMultiHitSignal?.top1Top5Spread ?? '0.000000')} (ngưỡng tham khảo &gt; ${TRANSITION_MULTI_HIT_TOP1_TOP5_THRESHOLD})<br>
    <strong>Chênh lệch hạng 1 và 2:</strong> ${escapeHtml(transitionMultiHitSignal?.top1Top2Gap ?? '0.000000')} (ngưỡng tham khảo &gt; ${TRANSITION_MULTI_HIT_TOP1_TOP2_THRESHOLD})<br>
    <strong>Điểm Z chuyển tiếp trung bình:</strong> ${escapeHtml(transitionMultiHitSignal?.averageTransitionZ ?? '0.000000')} (ngưỡng tham khảo &gt; ${TRANSITION_MULTI_HIT_AVERAGE_Z_THRESHOLD})<br>
    <strong>Đóng góp của ma trận:</strong> ${escapeHtml(TRANSITION_EMAIL_LABELS[transitionMultiHitSignal?.transitionContribution ?? 'Disabled (lambda=0)'])}<br>
    ${escapeHtml(describeTransitionSignal(transitionMultiHitSignal, transitionConfig.lambda))}<br>
    Tín hiệu thử nghiệm này không bảo đảm trúng từ 2 số.</p>
    <h4>Bộ lọc chọn kỳ — Thử nghiệm, chỉ để tham khảo</h4>
    <p><strong>Trạng thái chọn kỳ:</strong> ${escapeHtml(TRANSITION_EMAIL_LABELS[transitionMultiHitSignal?.experimentalPlayFilter.status ?? 'SKIP'])}<br>
    <strong>Chênh lệch hạng 1 và 5 đạt ngưỡng:</strong> ${transitionMultiHitSignal?.experimentalPlayFilter.spreadPassed ? 'Có' : 'Không'} (ngưỡng &gt; ${TRANSITION_MULTI_HIT_TOP1_TOP5_THRESHOLD})<br>
    <strong>Chênh lệch hạng 1 và 2 đạt ngưỡng:</strong> ${transitionMultiHitSignal?.experimentalPlayFilter.gapPassed ? 'Có' : 'Không'} (ngưỡng &gt; ${TRANSITION_MULTI_HIT_TOP1_TOP2_THRESHOLD})<br>
    <strong>Điểm Z chuyển tiếp trung bình trong ngưỡng:</strong> ${transitionMultiHitSignal?.experimentalPlayFilter.transitionZNotOverheated ? 'Có' : 'Không'} (ngưỡng &lt;= ${TRANSITION_MULTI_HIT_AVERAGE_Z_THRESHOLD})<br>
    ${escapeHtml(transitionMultiHitSignal?.experimentalPlayFilter.status === 'PLAY' ? 'Kỳ này đạt cả ba điều kiện của bộ lọc.' : 'Kỳ này chưa đạt đủ ba điều kiện của bộ lọc.')}<br>
    Bộ lọc thử nghiệm dùng dữ liệu lịch sử và không bảo đảm trúng.</p>`
    : '';

  return `<!doctype html>
<html lang="vi">
  <body>
    <h2>${escapeHtml(emailTitle)}</h2>
    <p><strong>Ngày lập dự đoán:</strong> ${escapeHtml(predictionDate)}<br>
    <strong>Ngày mở thưởng:</strong> ${escapeHtml(targetDate)}<br>
    <strong>Loại dự đoán:</strong> ${target === 'last2' ? 'Hai số cuối' : 'Ba số cuối'}<br>
    <strong>Số ngày lịch sử:</strong> ${historyDays}</p>
    ${missingHeadSection}
    ${daSoSection}
    ${transitionSection}
  </body>
</html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    const entities: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return entities[char];
  });
}

function shiftDate(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

main()
  .catch((error) => {
    logger.error('Mien Bac prediction failed', { error: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
  })
  .finally(disconnectDatabase);
